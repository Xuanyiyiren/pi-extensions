import { randomBytes } from "node:crypto";
import { setImmediate as nextTick } from "node:timers/promises";
import { isInput, type Args } from "./computer.ts";
import type { Result, WatchRegistration } from "./observe.ts";
import { batchStep, sequenceBudget, SequenceFailure } from "./sequence.ts";
import { cleanError } from "./transport.ts";

// The public API has one dispatch policy. Reads observe the FIFO; only local
// bookkeeping and emergency stop can bypass it. Read content is never retained.
export function isTask(args: Args) {
  return isInput(args) || args.action === "wait" || args.action === "waitUntil" || args.action === "watch" ||
    (args.action === "clipboard" && ["copy", "paste", "write", "clear"].includes(args.operation ?? ""));
}

type State = "queued" | "running" | "watching" | "completed" | "unmatched" | "failed" | "cancelled";
interface Summary { taskId: string; action: Args["action"]; target: string; status: State }
export interface Receipt extends Result {
  data: Summary & {
    queueMs: number; runMs: number; verifyMs?: number; imageOmitted?: boolean;
    error?: string; progress?: SequenceFailure["progress"];
  };
}
interface Task {
  summary: Summary;
  done: PromiseWithResolvers<void>;
  checkpoint: boolean;
  unread: boolean;
  watch?: AbortController;
  registered?: boolean;
  receipt?: Receipt;
}
interface Job {
  task: Task;
  args: Args;
  signal: AbortSignal;
  queued: number;
  run(args: Args, verifying: (dispatched?: object) => void, watch?: WatchRegistration): Promise<Result>;
}
interface Barrier {
  signal: AbortSignal;
  observe(): Promise<void>;
  reject(error: unknown): void;
}
const limit = 64;
const ms = (duration: number) => Math.max(0, Math.round(duration));

// One executor for observations, commands and input. Only pending jobs retain
// arguments (in particular typed text), never the receipt history.
export class DesktopQueue {
  private readonly jobs: (Job | Barrier)[] = [];
  private readonly history = new Map<string, Task>();
  private readonly prefix = randomBytes(3).toString("hex");
  private serial = 0;
  private pump?: Promise<void>;

  constructor(private readonly updated: (running: number, queued: number, watching: number) => void,
    private readonly remember: (taskId: string) => void) {}

  private update() {
    let queued = 0, running = 0, watching = 0;
    for (const { summary } of this.history.values()) {
      if (summary.status === "queued") queued++;
      if (summary.status === "running") running++;
      if (summary.status === "watching") watching++;
    }
    this.updated(running, queued, watching);
  }

  private push(item: Job | Barrier) {
    this.jobs.push(item);
    // Pi starts parallel sibling calls in source order. Give those calls one
    // event-loop turn to join the FIFO without a timer or a polling worker.
    this.pump ??= nextTick().then(async () => {
      while (this.jobs.length) {
        const next = this.jobs.shift()!;
        if ("observe" in next) {
          try {
            next.signal.throwIfAborted();
            await next.observe();
          } catch (error) {
            next.reject(error);
            this.block(next.signal, "an earlier observation failed");
          }
        } else if (next.task.watch) {
          // Only subscription and baseline are a FIFO barrier. The observation
          // promise stays owned by its ticket until timeout, match or stop.
          const ready = Promise.withResolvers<void>();
          const work = this.execute(next, { signal: next.task.watch.signal, ready: () => {
            next.signal.throwIfAborted();
            next.task.watch!.signal.throwIfAborted();
            next.task.registered = true;
            next.task.summary.status = "watching";
            this.update();
            ready.resolve();
          } });
          await Promise.race([ready.promise, work]);
        } else await this.execute(next);
      }
      this.pump = undefined;
    });
  }

  observe<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    const result = Promise.withResolvers<T>();
    this.push({ signal, reject: result.reject, observe: async () => { result.resolve(await work()); } });
    return result.promise;
  }

  submit(args: Args, target: string, signal: AbortSignal, run: Job["run"]) {
    signal.throwIfAborted();
    let watches = 0;
    for (const task of this.history.values()) {
      if (task.watch && !task.receipt) watches++;
      if (!task.registered && task.unread && task.receipt && task.summary.status !== "completed") {
        throw new Error(`Check computer task ${task.summary.taskId} before more input. Do not replay.`);
      }
    }
    if (args.action === "watch" && watches >= 8) throw new Error("At most eight active computer watches");
    if (this.history.size >= limit) {
      const old = [...this.history.values()].find(t => t.receipt && !t.unread);
      if (!old) throw new Error("Computer queue full. Read pending results before submitting more work.");
      this.history.delete(old.summary.taskId);
    }
    const taskId = `${this.prefix}-${++this.serial}`;
    const summary: Summary = { taskId, action: args.action, target, status: "queued" };
    // Keep only the decision signal, not the input arguments. A pixel watch
    // also has a captureAfter, but its trigger may need another model turn.
    const checkpoint = args.action !== "watch" && !!(args.captureAfter || args.verifyText || args.action === "waitUntil" ||
      args.steps?.some(step => step.action === "waitUntil"));
    const task: Task = { summary, done: Promise.withResolvers<void>(), checkpoint, unread: true };
    if (args.action === "watch") task.watch = new AbortController();
    this.history.set(taskId, task);
    this.push({ task, args: structuredClone(args), signal, run, queued: performance.now() });
    this.update();
    return { ticket: { ...summary }, done: task.done.promise };
  }

  list() { return [...this.history.values()].map(t => ({ ...t.summary })); }

  unwatch(id: string) {
    const task = this.history.get(id);
    if (!task?.watch) throw new Error("Unknown computer watch");
    if (!task.receipt) task.watch.abort(new Error("Watch cancelled"));
    return { ...task.summary, cancellationRequested: !task.receipt };
  }

  async result(id: string) {
    const task = this.history.get(id);
    if (!task) throw new Error("Unknown or expired computer task. The session or workspace may have changed.");
    await task.done.promise;
    if (this.history.get(id) !== task) throw new Error("Computer session or workspace changed");
    task.unread = false;
    return task.receipt!;
  }

  // Explicit result reads and automatic boundary delivery share one inbox.
  take(): Receipt[] {
    const receipts: Receipt[] = [];
    let blocked = false;
    for (const task of this.history.values()) {
      if (!task.receipt) {
        if (!task.registered) blocked = true;
        continue;
      }
      if (task.unread && (!blocked || task.registered)) {
        task.unread = false;
        receipts.push(task.receipt);
      }
    }
    return receipts;
  }

  async drain(turnTickets?: readonly string[]) {
    const unread = [...this.history.values()].filter(t => t.unread);
    let work = this.pump;
    if (turnTickets) {
      // FIFO: the last requested check covers earlier steps, but not later
      // independent work. Leave receipt consumption to take() in both paths.
      const check = unread.findLast(t => t.checkpoint && turnTickets.includes(t.summary.taskId));
      if (!check) return;
      work = check.done.promise;
    }
    const watches = unread.filter(t => t.watch);
    if (!watches.length) return work;
    // An event can arrive during a long sequence. Only the final boundary
    // ever waits for a watch on its own, and only if nothing else is ready.
    const event = Promise.race(watches.map(t => t.done.promise));
    if (work) await Promise.race([work, event]);
    if (!turnTickets && ![...this.history.values()].some(t => t.receipt && t.unread)) await event;
  }

  forget() {
    this.history.clear();
    this.update();
  }

  dropImage(id: string) {
    const task = this.history.get(id);
    if (task?.receipt?.png) task.receipt = { data: { ...task.receipt.data, imageOmitted: true } };
  }

  // Cancel, do not pause and later replay. Observations survive an input
  // failure, but no work survives the revocation of its session generation.
  cancel(signal: AbortSignal) {
    for (let i = this.jobs.length - 1; i >= 0; i--) {
      const job = this.jobs[i];
      if (job.signal !== signal) continue;
      this.jobs.splice(i, 1);
      if ("observe" in job) job.reject(signal.reason);
      else this.finish(job, "cancelled", { data: { error: `Not sent: ${cleanError(signal.reason)}` } });
    }
    this.update();
  }

  private block(signal: AbortSignal, reason: string) {
    for (let i = this.jobs.length - 1; i >= 0; i--) {
      const job = this.jobs[i];
      if (job.signal !== signal || !("task" in job)) continue;
      this.jobs.splice(i, 1);
      this.finish(job, "cancelled", { data: { error: `Not sent: ${reason}. Observe before continuing.` } });
    }
    this.update();
  }

  private finish(job: Job, status: State, result: Result, start?: number, verification?: number) {
    const { task, queued } = job;
    const now = performance.now();
    task.summary.status = status;
    const timing = { queueMs: ms((start ?? now) - queued), runMs: ms(now - (start ?? now)),
      ...(verification !== undefined && { verifyMs: ms(now - verification) }) };
    task.receipt = { ...result, data: { ...result.data, ...timing, ...task.summary } };
    if (result.png && this.history.get(task.summary.taskId) === task) this.remember(task.summary.taskId);
    task.done.resolve();
  }

  // Stop at the first observation, explicit sequence, dynamic target or
  // verification. A fixed after-image can ride on the last pointer operation.
  private group(first: Job) {
    const jobs = [first];
    const head = batchStep(first.args);
    if (!head || head.last) return { jobs, request: first.args };
    const steps = [head.step];
    let duration = head.duration;
    while (this.jobs.length) {
      const next = this.jobs[0];
      if (!("task" in next) || next.signal !== first.signal || next.task.summary.target !== first.task.summary.target ||
          next.args.window !== first.args.window || next.args.monitor !== first.args.monitor) break;
      const candidate = batchStep(next.args);
      if (!candidate || duration + candidate.duration > sequenceBudget) break;
      this.jobs.shift();
      jobs.push(next);
      steps.push(candidate.step);
      duration += candidate.duration;
      if (candidate.last) break;
    }
    const { window, monitor, captureAfter, settleMs } = jobs.at(-1)!.args;
    const request: Args = jobs.length === 1 ? first.args : { action: "sequence", steps, window, monitor, captureAfter, settleMs };
    return { jobs, request };
  }

  private async execute(first: Job, watch?: WatchRegistration) {
    const { jobs, request } = this.group(first);
    const start = performance.now();
    let verification: number | undefined;
    let dispatched: object | undefined;
    for (const { task } of jobs) task.summary.status = "running";
    this.update();
    const finish = (index: number, state: State, result: Result) => {
      const job = jobs[index];
      if (jobs.length > 1) {
        const { x, y } = job.args;
        result = { ...result, data: { ...result.data, requestedPoint: { x, y },
          batch: { id: first.task.summary.taskId, step: index + 1, size: jobs.length } } };
      }
      this.finish(job, state, result, start, index === jobs.length - 1 ? verification : undefined);
    };
    const sent = { data: { sent: true, verification: "notRequested" } };
    try {
      first.signal.throwIfAborted();
      watch?.signal.throwIfAborted();
      const result = await first.run(request, data => {
        verification = performance.now();
        dispatched = data;
      }, watch);
      first.signal.throwIfAborted();
      watch?.signal.throwIfAborted();
      const data = result.data as { verification?: string; matched?: boolean; completed?: number };
      // Only the last task has an observed cursor, focus or screenshot.
      if (jobs.length > 1) delete data.completed;
      for (let i = 0; i < jobs.length - 1; i++) finish(i, "completed", sent);
      const unmatched = data.verification === "unmatched" || data.matched === false;
      finish(jobs.length - 1, unmatched ? "unmatched" : "completed", result);
    } catch (error) {
      const progress = error instanceof SequenceFailure ? error.progress : undefined;
      // Preserve the confirmed dispatch even if a later wait, capture or
      // file write fails. A batch-wide count does not belong to one ticket.
      const confirmed = jobs.length > 1 && dispatched !== undefined;
      const observation = error instanceof SequenceFailure && !first.signal.aborted ? error.observation : undefined;
      const failed = { data: { ...(confirmed ? { sent: true } : dispatched), ...observation?.data, error: cleanError(error), ...(progress && { progress }) }, png: observation?.png };
      for (let i = 0; i < jobs.length; i++) {
        // A lost reply cannot establish which steps ran. Never split/retry.
        if (jobs.length > 1 && i < (confirmed ? jobs.length - 1 : progress?.completed ?? 0)) finish(i, "completed", sent);
        else if (jobs.length === 1 || !progress || i + 1 === progress.failedStep) {
          finish(i, first.signal.aborted || watch?.signal.aborted ? "cancelled" : "failed", failed);
        } else finish(i, "cancelled", { data: { error: `Not sent: batch step ${progress.failedStep} failed.` } });
      }
    }
    const problem = jobs.find(job => job.task.summary.status === "failed") ?? jobs.find(job => job.task.summary.status !== "completed");
    if (problem && !first.task.registered) this.block(first.signal, `task ${problem.task.summary.taskId} ${problem.task.summary.status}`);
    else this.update();
  }
}
