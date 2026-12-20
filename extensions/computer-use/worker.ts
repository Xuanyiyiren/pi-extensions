import { spawn } from "node:child_process";
import type { RemoteExecution } from "../ssh-remote/src/workspace/exec.ts";
import type { SshRunOptions } from "../ssh-remote/src/transport/client.ts";

type Remote = Extract<RemoteExecution, { kind: "remote" }>;
type Writer = (data?: Buffer) => void;
const maxBytes = 32 * 1024 * 1024;

function local(file: string, options: SshRunOptions) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(file, ["serve"], { windowsHide: true, stdio: "pipe" });
    let force: NodeJS.Timeout | undefined;
    const kill = () => {
      // Give the native worker time to release a held button.
      child.kill("SIGTERM");
      force ??= setTimeout(() => child.kill("SIGKILL"), 800);
      force.unref();
    };
    options.signal!.addEventListener("abort", kill, { once: true });
    child.on("error", reject);
    child.on("close", () => {
      clearTimeout(force);
      options.signal!.removeEventListener("abort", kill);
      resolve();
    });
    child.stdout.on("data", options.onStdout!);
    child.stderr.on("data", options.onStderr!);
    child.stdin.on("error", kill);
    options.onStdin!(data => {
      if (data === undefined) child.stdin.end();
      else child.stdin.write(data);
    });
  });
}

export type Source = "x11" | "atspi" | "ax" | "winEvent" | "uia" | "sample";
export interface Subscription {
  source: Source;
  result: Promise<Buffer>;
  arm(): void;
  cancel(): void;
}
interface Pending {
  response: PromiseWithResolvers<Buffer>;
  ready?: PromiseWithResolvers<Source>;
  pulse?: () => void;
  active?: boolean;
}
// A complete error frame is a request failure, not a broken pipe.
export class DesktopError extends Error {}

// PI2 frames can be split or concatenated arbitrarily by SSH. Never replay a
// request: even a truncated frame may follow a fully dispatched input.
export class DesktopWorker {
  private readonly stop = new AbortController();
  private readonly done: Promise<void>;
  private write?: Writer;
  private readonly pending = new Map<number, Pending>();
  private serial = 0;
  private header = "";
  private frame?: { id: number; kind: string; body: Buffer; offset: number };
  private error = "";
  private closed = false;
  readonly ready: Promise<Buffer>;

  constructor(launch: string, signal: AbortSignal, remote?: Remote) {
    this.ready = this.receive(0, signal, 8_000).response.promise;
    const options: SshRunOptions = {
      signal: this.stop.signal, captureOutput: false,
      onStdin: write => {
        if (this.closed || this.write) write();
        else this.write = write;
      },
      onStdout: chunk => this.push(chunk),
      onStderr: chunk => { this.error = (this.error + chunk.toString("utf8")).slice(-1024); },
    };
    const running = remote ? remote.run(launch, options) : local(launch, options);
    this.done = running.then(() => this.fail(new Error(this.error || "Desktop helper exited")), error => this.fail(error));
  }

  private fail(error: Error) {
    this.closed = true;
    for (const p of this.pending.values()) {
      p.ready?.reject(error);
      p.response.reject(error);
    }
    this.pending.clear();
    this.frame = undefined;
  }

  private push(chunk: Buffer) {
    while (!this.closed && chunk.length) {
      if (!this.frame) {
        const newline = chunk.indexOf(10);
        this.header += chunk.subarray(0, newline < 0 ? chunk.length : newline).toString("latin1");
        if (this.header.length <= 40 && newline < 0) return;
        const match = /^PI2 (0|[1-9]\d{0,9}) (result|error|ready|signal) (\d{1,8})\r?$/.exec(this.header);
        if (newline < 0 || !match || Number(match[3]) > maxBytes || !this.pending.has(Number(match[1]))) {
          void this.close(new Error("Invalid desktop frame or result exceeds 32 MiB"));
          return;
        }
        this.frame = { id: Number(match[1]), kind: match[2], body: Buffer.allocUnsafe(Number(match[3])), offset: 0 };
        this.header = "";
        chunk = chunk.subarray(newline + 1);
      }
      const frame = this.frame;
      const n = chunk.copy(frame.body, frame.offset);
      frame.offset += n;
      if (frame.offset < frame.body.length) return;
      this.frame = undefined;
      chunk = chunk.subarray(n);
      const { id, kind, body } = frame;
      const p = this.pending.get(id)!;
      if (kind === "ready" && p.ready && !p.active && /^(x11|atspi|ax|winEvent|uia|sample)$/.test(body.toString())) {
        p.active = true;
        p.ready.resolve(body.toString() as Source);
      } else if (kind === "signal" && p.active && !body.length) {
        p.pulse!();
      } else if (kind === "result" && (!p.ready || p.active)) {
        this.pending.delete(id);
        p.response.resolve(body);
      } else if (kind === "error" && id !== 0) {
        this.pending.delete(id);
        const error = new DesktopError(body.subarray(0, 4096).toString());
        p.ready?.reject(error);
        p.response.reject(error);
      } else {
        void this.close(new Error("Unexpected desktop response"));
        return;
      }
    }
  }

  private receive(id: number, signal: AbortSignal, ms: number, pulse?: () => void): Pending {
    const pending: Pending = { response: Promise.withResolvers<Buffer>(), pulse, ready: pulse && Promise.withResolvers<Source>() };
    this.pending.set(id, pending);
    const abort = () => { void this.close(new Error("Desktop request cancelled")); };
    const timeout = setTimeout(() => { void this.close(new Error("Desktop helper timed out")); }, ms);
    signal.addEventListener("abort", abort, { once: true });
    const cleanup = () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
    };
    void pending.response.promise.then(cleanup, cleanup);
    return pending;
  }

  private send(id: number, line: string) {
    if (!this.pending.has(id)) return;
    try { this.write!(Buffer.from(`${id} ${line}\n`)); }
    catch (error) { void this.close(error as Error); }
  }

  async request(payload: string, signal: AbortSignal, waitMs = 0, probe = false) {
    signal.throwIfAborted();
    if (this.closed || !this.write) throw new Error("Desktop helper unavailable. Observe again.");
    const id = ++this.serial;
    const pending = this.receive(id, signal, 25_000 + waitMs);
    this.send(id, `${probe ? "probe" : "call"} ${payload}`);
    return pending.response.promise;
  }

  async listen(payload: string, signal: AbortSignal, pulse: () => void): Promise<Subscription> {
    signal.throwIfAborted();
    if (this.closed || !this.write) throw new Error("Desktop helper unavailable. Observe again.");
    const id = ++this.serial;
    const pending = this.receive(id, signal, 70_000, pulse);
    this.send(id, `listen ${payload}`);
    const source = await pending.ready!.promise;
    return { source, result: pending.response.promise, arm: () => this.send(id, "arm"), cancel: () => this.send(id, "cancel") };
  }

  async close(error = new Error("Desktop helper stopped")) {
    if (!this.closed) {
      this.fail(error);
      // EOF is the cross-platform stop signal. Terminating a Windows process
      // immediately would skip the native button/key release path.
      try { this.write?.(); } catch { this.stop.abort(); }
    }
    const timer = setTimeout(() => this.stop.abort(), 1200);
    try { await this.done; } finally { clearTimeout(timer); }
  }
}
