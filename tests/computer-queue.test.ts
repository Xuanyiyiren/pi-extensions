import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, validateToolArguments } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, initTheme, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { PNG } from "pngjs";
import computer from "../extensions/computer-use/index.ts";
import type { Args } from "../extensions/computer-use/computer.ts";
import type { Target } from "../extensions/computer-use/transport.ts";

const old = process.env.PI_CODING_AGENT_DIR;
let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "pi-desktop-queue-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  await writeFile(join(dir, "99extensions.json"), JSON.stringify({ "computer-use": { visuals: false, autoCheck: false } }));
});
after(async () => {
  if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = old;
  await rm(dir, { recursive: true, force: true });
});

const window = "123";
const crop = { x: 1, y: 2, width: 8, height: 6 };
const png = PNG.sync.write(new PNG({ width: crop.width, height: crop.height }));
const click = { action: "click", x: 80, y: 90, mode: "instant", window } as const;
const sequence: Args = { action: "sequence", window, steps: [{ action: "move", x: 23, y: 45 }, { action: "wait", ms: 20 }] };
const snap = { action: "screenshot", ...crop } as const;
const json = (data: unknown) => Buffer.from(JSON.stringify(data));

// Gate actual native dispatch, not tool submission. No display, network or
// real user settings are consulted, including in the Pi session tests.
function desktop() {
  const requests: any[] = [];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let busy = false;
  let cursor = { x: 10, y: 12 };
  const state = { hold: false, closes: 0, aborts: 0, error: "", badCapture: false };
  const target: Target = {
    label: "devbox", remote: true, persistent: true,
    async close() { state.closes++; },
    async invoke(req: any, signal) {
      assert.equal(busy, false, "overlapping worker requests");
      busy = true;
      requests.push(req);
      try {
        signal.throwIfAborted();
        if (req.action === "status" || req.action === "windows") {
          const frame = { x: 0, y: 0, width: 600, height: 400 };
          return json({ platform: "x11", cursor, listWindows: true, mouse: true, keyboard: true,
            capture: true, focusAvailable: true, uia: false, monitors: [{ ...frame, primary: true, id: "screen" }],
            windows: [{ ...frame, id: window, title: "Editor" }, { ...frame, id: "456", title: "Second" }] });
        }
        if (req.action === "screenshot") return state.badCapture ? Buffer.alloc(0) : png;
        if (state.hold) {
          entered.resolve();
          await Promise.race([release.promise, once(signal, "abort").then(() => { state.aborts++; signal.throwIfAborted(); })]);
        }
        if (state.error) throw new Error(state.error);
        for (const s of req.steps ?? [req]) if (s.x !== undefined) cursor = { x: s.x, y: s.y };
        const result = json({ cursor, completed: req.steps?.length, ...(state.badCapture && req.afterRegion && { captureError: "Desktop capture failed" }) });
        return req.afterRegion ? Buffer.concat([result, Buffer.of(10), png]) : result;
      } finally { busy = false; }
    },
  };
  return { target, requests, actions: () => requests.map(r => r.action), state, entered, release };
}

function fixture(t: TestContext) {
  const d = desktop();
  const hooks = new EventEmitter();
  const events = new EventEmitter();
  const statuses: string[] = [];
  const ctx = { cwd: "/local/workspace", ui: { setStatus: (_: string, s: string) => statuses.push(s), notify() {} } };
  let tool: any;
  computer({ events, on: hooks.on.bind(hooks), registerTool(t: unknown) { tool = t; }, registerCommand() {},
    registerMessageRenderer(name: string, render: (...args: any[]) => any) { hooks.on(name, render); },
  } as unknown as ExtensionAPI, () => d.target);
  const emit = (name: string, e: any = {}) => hooks.listeners(name).map(fn => fn(e, ctx)).at(-1);
  emit("session_start");
  t.after(async () => { d.release.resolve(); await emit("session_shutdown"); });
  let serial = 0;
  async function call(args: Args, signal?: AbortSignal) {
    const id = `call-${serial++}`;
    const checked = validateToolArguments(tool, { name: "computer", id, arguments: args });
    return tool.execute(id, checked, signal, undefined, ctx);
  }
  const turn = async (final = true, extra = {}) => emit("turn_end", { entries: [], outcome: "completed", continue: false,
    message: { role: "assistant", stopReason: final ? "stop" : "toolUse" }, toolResults: final ? [] : [{}], ...extra });
  const boundary = (...replies: { details: unknown }[]) => turn(false, {
    toolResults: replies.map(({ details }) => ({ toolName: "computer", details })),
  });
  const tasks = async () => (await call({ action: "tasks" })).details.tasks;
  const collect = (taskId: string) => call({ action: "tasks", taskId });
  return { ...d, events, statuses, emit, call, turn, boundary, tasks, collect };
}

const watch: Args = { action: "watch", event: "windowOpened", title: "Dialog", timeoutMs: 2500 };

function observe(h: ReturnType<typeof desktop>) {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const done = Promise.withResolvers<Buffer>();
  const checked = Promise.withResolvers<void>();
  const state = { matched: false, arms: 0, released: 0, samples: 0, wake: () => {} };
  const invoke = h.target.invoke;
  h.target.listen = async (req, signal, pulse) => {
    assert.equal(req.action, "windows");
    state.wake = pulse;
    started.resolve();
    await gate.promise;
    signal.throwIfAborted();
    return { source: "x11", result: done.promise,
      arm() { state.arms++; }, cancel() { state.released++; done.resolve(Buffer.alloc(0)); } };
  };
  h.target.invoke = async (req, signal, stream, probe) => {
    if (!probe) return invoke(req, signal, stream);
    assert.equal(req.action, "windows");
    const frame = { x: 0, y: 0, width: 600, height: 400 };
    if (++state.samples > 1) checked.resolve();
    return json({ platform: "x11", listWindows: true, mouse: true, keyboard: true, capture: true, focusAvailable: true,
      uia: false, monitors: [{ ...frame, primary: true, id: "screen" }],
      windows: state.matched ? [{ ...frame, title: "Dialog", id: "777" }] : [] });
  };
  return { state, gate, started, done, checked };
}

const receipts = (entry: any) => entry.content.slice(1).filter((p: any) => p.type === "text").map((p: any) => JSON.parse(p.text));
const states = (items: any[]) => items.map(item => item.status);
const images = (entry: any) => entry.content.filter((p: any) => p.type === "image");

test("watch: registration fences the FIFO; coalesced invalidations must be rechecked during a running sequence", { timeout: 6000 }, async t => {
  const h = fixture(t), w = observe(h);
  h.state.hold = true;
  const listener = await h.call(watch);
  const shot = await h.call({ ...sequence, captureAfter: crop, settleMs: 0 });
  await w.started.promise;
  assert.deepEqual(h.actions(), ["status"]);
  assert.equal(w.state.samples, 0);
  w.gate.resolve();
  await h.entered.promise;
  assert.equal(w.state.samples, 1);
  assert.deepEqual(states(await h.tasks()), ["watching", "running"]);
  w.state.wake(); w.state.wake();
  await w.checked.promise;
  await tick();
  assert.equal(w.state.arms, 1);
  assert.equal(await h.turn(false), undefined);
  const waiting = h.boundary(listener, shot);
  w.state.matched = true;
  w.state.wake();
  const [event] = receipts((await waiting).entries[0]);
  assert.equal(event.window.id, "777");
  assert.deepEqual([event.samples, event.signals, event.source, w.state.released], [3, 3, "x11", 1]);
  assert.deepEqual(states(await h.tasks()), ["completed", "running"]);
  h.release.resolve();
  const [entry] = (await h.turn()).entries;
  assert.deepEqual(receipts(entry).map((r: any) => r.action), ["sequence"]);
  assert.equal(images(entry).length, 1);
  assert.equal(await h.turn(), undefined);
});

test("watch: no periodic reads, unmatched watches do not gate input and unread actions bypass them", { timeout: 5000 }, async t => {
  const h = fixture(t), w = observe(h);
  w.gate.resolve();
  const task = (await h.call({ ...watch, timeoutMs: 650 })).details;
  await h.call(click);
  await h.call(snap);
  const one = receipts((await h.turn(false)).entries[0]);
  assert.deepEqual(one.map((r: any) => r.action), ["click"]);
  assert.equal(w.state.samples, 1);
  const receipt = (await h.collect(task.taskId)).details;
  assert.equal(receipt.status, "unmatched");
  assert.equal(receipt.signals, 0);
  assert.equal(receipt.samples, 2, "only baseline and final reconciliation");
  await h.call(click);
  await h.turn();
  assert.equal(h.actions().filter(a => a === "click").length, 2);
});

test("watch: registration failure blocks input; unwatch and stop release pending sources exactly once", async t => {
  for (const mode of ["fail", "unwatch", "stop", "disconnect"]) {
    const h = fixture(t), w = observe(h);
    const task = (await h.call(watch)).details;
    const next = (await h.call(click)).details;
    await w.started.promise;
    if (mode === "fail") {
      w.gate.reject(new Error("Provider refused subscription"));
      assert.equal((await h.collect(next.taskId)).details.status, "cancelled");
      assert.match((await h.collect(task.taskId)).details.error, /refused/);
      assert.deepEqual(h.actions(), ["status"]);
      continue;
    }
    w.gate.resolve();
    await h.collect(next.taskId);
    await assert.rejects(h.call({ action: "unwatch", taskId: next.taskId }), /Unknown computer watch/);
    if (mode === "disconnect") w.done.reject(new Error("Connection lost"));
    else if (mode === "unwatch") await h.call({ action: "unwatch", taskId: task.taskId });
    else await h.call({ action: "stop" });
    const end = (await h.collect(task.taskId)).details;
    assert.equal(end.status, mode === "disconnect" ? "failed" : "cancelled");
    assert.equal(w.state.released, 1);
    w.state.wake();
    assert.equal(await h.turn(), undefined);
    if (mode === "unwatch") assert.ok((await h.call(snap)).content.some((p: any) => p.type === "image"));
  }
});

test("watch: enforce the outstanding limit and drop stale events and receipts on workspace switch", async t => {
  const h = fixture(t);
  let registered = 0;
  const releases: (() => void)[] = [];
  h.target.listen = async (_req, _signal, pulse) => {
    registered++;
    const done = Promise.withResolvers<Buffer>();
    return { source: "x11", arm() {}, result: done.promise, cancel() {
      releases.push(pulse);
      done.resolve(Buffer.alloc(0));
    } };
  };
  const ids = [];
  for (let i = 0; i < 8; i++) ids.push((await h.call(watch)).details.taskId);
  await assert.rejects(h.call(watch), /eight active/);
  await h.call(snap);
  assert.equal(registered, 8);
  assert.deepEqual(states(await h.tasks()), Array(8).fill("watching"));
  const stale = assert.rejects(h.collect(ids[0]), /workspace changed/);
  h.events.emit("ssh-remote:environment", { action: "disconnect" });
  await stale;
  await tick();
  assert.equal(releases.length, 8);
  assert.equal(new Set(releases).size, 8);
  for (const pulse of releases) pulse();
  assert.deepEqual(await h.tasks(), []);
  assert.equal(await h.turn(), undefined);
});

test("desktop FIFO: tickets precede dispatch; reads fence work and tasks never overtake a sequence", { timeout: 5000 }, async t => {
  const h = fixture(t);
  h.state.hold = true;
  const { details: ticket } = await h.call(sequence);
  assert.deepEqual(ticket, { status: "queued", taskId: ticket.taskId, action: "sequence", target: "devbox" });
  assert.deepEqual(h.actions(), []);
  await h.entered.promise;
  const read = h.call(snap);
  const last = (await h.call(click)).details;
  assert.deepEqual(states(await h.tasks()), ["running", "queued"]);
  assert.match(h.statuses.at(-1)!, /1 running.*1 queued/);
  assert.equal(await h.turn(false), undefined);
  assert.deepEqual(h.actions(), ["status", "windows", "sequence"]);
  h.release.resolve();
  assert.deepEqual(JSON.parse((await read).content[0].text).cursor, { x: 23, y: 45 });
  const final = await h.collect(last.taskId);
  assert.ok(final.details.sent && final.details.runMs >= 0 && final.details.queueMs >= 0);
  assert.deepEqual(h.actions(), ["status", "windows", "sequence", "status", "screenshot", "windows", "click"]);
  const prior = { type: "custom", customType: "existing", data: 1 };
  const notice = await h.turn(false, { entries: [prior] });
  assert.equal(notice.entries[0], prior);
  assert.equal(notice.continue, undefined);
  assert.deepEqual(receipts(notice.entries[1]).map((r: any) => [r.taskId, r.completed]), [[ticket.taskId, 2]]);
  assert.equal(await h.turn(), undefined);
  assert.equal(h.statuses.at(-1), undefined);
  await h.emit("agent_end");
  assert.equal(h.state.closes, 1);
  await assert.rejects(h.collect(ticket.taskId), /expired/);
});

test("desktop FIFO: adjacent guarded clicks share a probe, input and inline image, not invented intermediate cursors", async t => {
  const h = fixture(t);
  Object.assign(h.target, { inlineRegion: true });
  await h.call({ action: "start" });
  h.requests.length = 0;
  const tickets = await Promise.all([80, 170, 260].map((x, i) => h.call({ ...click, x, ...(i === 2 && { captureAfter: crop, settleMs: 0 }) })));
  const notice = await h.turn();
  assert.equal(notice.continue, true);
  assert.deepEqual(h.actions(), ["windows", "sequence"]);
  assert.equal(h.requests[1].guard.id, window);
  assert.deepEqual(h.requests[1].steps.map((s: any) => s.x), [80, 170, 260]);
  const [entry] = notice.entries;
  const results = receipts(entry);
  for (const [i, r] of results.entries()) {
    assert.ok(r.sent && r.status === "completed");
    assert.equal(r.taskId, tickets[i].details.taskId);
    assert.deepEqual(r.batch, { id: results[0].taskId, size: 3, step: i + 1 });
    assert.equal(r.completed, undefined);
    assert.deepEqual(r.cursor, i === 2 ? { x: 260, y: 90 } : undefined);
  }
  assert.equal(images(entry).length, 1);
  assert.deepEqual(Buffer.from(images(entry)[0].data, "base64"), png);
  assert.equal(await h.turn(), undefined);
});

test("model context shortens only repetitive dispatches, retaining the final observation and full saved receipts", async t => {
  const h = fixture(t);
  for (let i = 0; i < 32; i++) await h.call({ ...click, x: 50 + i });
  const [entry] = (await h.turn()).entries;
  const original = receipts(entry);
  const messages = [structuredClone({ ...entry, role: "custom" })];
  h.emit("context", { messages });
  const text = (m: any) => m.content.map((b: any) => b.text).join("");
  const brief = text(messages[0]);
  assert.ok(brief.length < text(entry).length / 3);
  for (const r of original) assert.ok(brief.includes(r.taskId));
  assert.match(brief, /click sent \(unchecked\)/);
  assert.deepEqual(JSON.parse(messages[0].content.at(-1).text), original.at(-1));
  assert.deepEqual(receipts(entry), original);
  assert.deepEqual((await h.collect(original[0].taskId)).details.batch, original[0].batch);
});

test("desktop FIFO: do not batch across state-dependent boundaries, guards or the native time budget", async t => {
  const h = fixture(t);
  for (const args of [click, { ...click, x: "$cursor.x + 1" }, { ...click, window: "456" }, click,
    { ...click, modifiers: ["ctrl"] }, { ...click, captureAfter: { ...crop, x: "1+0" }, settleMs: 0 }] as Args[]) {
    await h.call(args);
  }
  await h.call({ action: "click", x: 30, y: 45 });
  await h.call({ action: "move", x: 34, y: 55 });
  for (let i = 0; i < 4; i++) await h.call({ ...click, holdMs: 5000 });
  await h.turn();
  assert.ok((await h.tasks()).every((r: any) => r.status === "completed"));
  assert.equal(h.actions().filter(a => a === "click").length, 8);
  assert.equal(h.requests.filter(r => r.action === "click")[1].x, 81);
  assert.deepEqual(h.requests.filter(r => r.steps).map(r => r.steps.length), [3]);
});

test("desktop FIFO: map failures to the dispatched prefix, never split lost replies or run dependent input", async t => {
  for (const mode of ["partial", "preflight", "lost", "capture", "inline"]) {
    const h = fixture(t);
    h.state.error = mode === "partial" ? "Step 2: Window changed" : mode === "lost" ? "Connection lost" : "";
    h.state.badCapture = mode === "capture" || mode === "inline";
    if (mode === "inline") Object.assign(h.target, { inlineRegion: true });
    for (let i = 1; i <= 3; i++) await h.call({ ...click, x: i === 2 && mode === "preflight" ? 900 : i * 40,
      ...(h.state.badCapture && i === 3 && { captureAfter: crop, settleMs: 0 }) });
    await h.call(sequence);
    await h.call({ action: "windows" });
    await assert.rejects(h.call(click), /Check computer task/);
    const r = receipts((await h.turn()).entries[0]);
    assert.deepEqual(states(r), mode === "partial" ? ["completed", "failed", "cancelled", "cancelled"] :
      mode === "preflight" ? ["cancelled", "failed", "cancelled", "cancelled"] :
      mode === "lost" ? ["failed", "failed", "failed", "cancelled"] : ["completed", "completed", "failed", "cancelled"]);
    assert.equal(h.actions().filter(a => a === "sequence").length, mode === "preflight" ? 0 : 1);
    assert.equal(h.actions().at(-1), "windows");
    if (h.state.badCapture) assert.ok(r[2].sent && /capture failed/.test(r[2].error));
    if (mode === "lost") assert.ok(!r.some((v: any) => v.sent || v.progress));
    if (mode === "partial") assert.deepEqual(r[1].progress, { phase: "dispatch", completed: 1, failedStep: 2, total: 3, mayHaveRun: true });
    assert.equal(await h.turn(), undefined);
  }
});

test("desktop FIFO: a gated sequence is one checkpoint with one receipt, including a failed gate's requested PNG", async t => {
  for (const match of [true, false]) {
    const h = fixture(t);
    const ticket = await h.call({ action: "sequence", window, steps: [click,
      { action: "waitUntil", condition: "window", title: match ? "Second" : "Missing", window: "456", as: "$panel", timeoutMs: 80 },
      { action: "move", window: "$panel", x: "$window.centerX", y: "$window.centerY" }],
      ...(!match && { captureAfter: crop, settleMs: 0 }) });
    const tail = !match && await h.call(click);
    const boundary = await h.boundary(ticket, ...(tail ? [tail] : []));
    const entry = boundary.entries[0];
    const [r, cancelled] = receipts(entry);
    assert.equal(r.taskId, ticket.details.taskId);
    assert.equal(r.status, match ? "completed" : "failed");
    assert.equal(h.actions().filter(a => a === "sequence").length, match ? 2 : 1);
    if (match) {
      assert.equal(r.bindings.$panel, "456");
      assert.equal(r.completed, 3);
      assert.equal(images(entry).length, 0);
    } else {
      assert.deepEqual(r.progress, { phase: "dispatch", completed: 1, failedStep: 2, total: 3, mayHaveRun: false });
      assert.equal(r.waits[0].matched, false);
      assert.equal(r.waits[0].condition, "window");
      assert.equal(cancelled.status, "cancelled");
      assert.equal(h.actions().includes("click"), false);
      assert.deepEqual(Buffer.from(images(entry)[0].data, "base64"), png);
    }
    assert.equal(await h.turn(), undefined);
  }
});

test("desktop FIFO: a verification mismatch or wait timeout cancels inputs but leaves observations usable", async t => {
  for (const args of [{ ...click, verifyChange: true, captureAfter: crop, settleMs: 0 },
    { action: "waitUntil", condition: "window", title: "Missing", timeoutMs: 50 }] as Args[]) {
    const h = fixture(t);
    await h.call(args);
    await h.call(sequence);
    await h.call(snap);
    const [first, second] = receipts((await h.turn()).entries[0]);
    assert.equal(first.status, "unmatched");
    assert.ok(first.verifyMs >= 0 && (first.verification === "unmatched" || first.timedOut));
    assert.equal(second.status, "cancelled");
    assert.match(second.error, /Not sent/);
    assert.ok(!h.actions().includes("sequence"));
    assert.equal(h.actions().at(-1), "screenshot");
    await h.call({ action: "wait", ms: 0 });
    assert.equal(receipts((await h.turn()).entries[0])[0].status, "completed");
  }
});

test("desktop FIFO: stop and abort remain live after the ticket, revoke the in-flight job and discard the tail", { timeout: 5000 }, async t => {
  for (const reason of ["stop", "abort", "workspace", "tree", "shutdown"]) {
    const h = fixture(t);
    const controller = new AbortController();
    h.state.hold = true;
    const first = await h.call(sequence, controller.signal);
    await h.entered.promise;
    await h.call(click);
    const read = assert.rejects(h.call(snap), /changed/);
    if (reason === "stop") await h.call({ action: "stop" });
    if (reason === "abort") controller.abort();
    if (reason === "workspace") h.events.emit("ssh-remote:environment", { action: "disconnect" });
    if (reason === "tree") await h.emit("session_before_tree");
    if (reason === "shutdown") await h.emit("session_shutdown");
    await read;
    await tick();
    assert.equal(h.state.aborts, 1);
    assert.equal(h.state.closes, 1);
    assert.deepEqual(h.actions(), ["status", "windows", "sequence"]);
    if (reason === "stop" || reason === "abort") {
      assert.deepEqual(states(await h.tasks()), ["cancelled", "cancelled"]);
      assert.equal((await h.collect(first.details.taskId)).isError, true);
      assert.equal(await h.turn(true, { outcome: "aborted" }), undefined);
    } else {
      assert.deepEqual(await h.tasks(), []);
      await assert.rejects(h.collect(first.details.taskId), /expired/);
      assert.equal(await h.turn(), undefined);
    }
  }
});

test("desktop FIFO: a remote cwd change cannot redirect a queued PNG; failed writes retain dispatch evidence", async t => {
  const h = fixture(t);
  const saved: string[] = [];
  let cwd = "/srv/project";
  h.events.on("@99percentpeople/pi-workspace-files/request-v1", req => req.claim("fixture", {
    resolvePath: (name: string) => `${cwd}/${name}`, dirname: () => "/srv/project", exists: async () => false, mkdir: async () => {},
    async writeFile(path: string, data: Buffer) {
      if (path.endsWith("failed.png")) throw new Error("Write failed");
      assert.deepEqual(data, png);
      saved.push(path);
    },
  }));
  const args = { ...sequence, captureAfter: crop, settleMs: 0 };
  await h.call({ ...args, path: "image.png" });
  cwd = "/srv/other";
  h.events.emit("ssh-remote:environment", { action: "change-cwd", status: "succeeded" });
  await h.call({ ...args, path: "failed.png" });
  await h.call(click);
  const r = receipts((await h.turn()).entries[0]);
  assert.deepEqual(saved, ["/srv/project/image.png"]);
  assert.deepEqual(states(r), ["completed", "failed", "cancelled"]);
  assert.ok(r[1].sent && r[1].completed === 2);
  assert.match(r[1].error, /saving the capture failed/);
  assert.equal(h.actions().filter(a => a === "sequence").length, 2);
  assert.ok(!h.actions().includes("click"));
});

test("desktop FIFO: bounded history and PNG retention; context filtering leaves original results intact", async t => {
  const h = fixture(t);
  const ids = [];
  for (let i = 0; i < 64; i++) {
    const args: Args = i < 3 ? { ...click, captureAfter: crop, settleMs: 0 } : { action: "wait", ms: 0 };
    ids.push((await h.call(args)).details.taskId);
  }
  await assert.rejects(h.call(click), /queue full/);
  const [entry] = (await h.turn()).entries;
  assert.equal(receipts(entry).length, 64);
  assert.deepEqual(entry.details.images, ids.slice(1, 3));
  assert.equal((await h.collect(ids[0])).details.imageOmitted, true);
  await h.call(snap);
  const messages = [structuredClone({ ...entry, role: "custom" })];
  h.emit("context", { messages });
  assert.equal(images(messages[0]).length, 1);
  assert.equal(images(entry).length, 2);
  const repeated = await h.collect(ids[2]);
  messages.push({ ...repeated, role: "toolResult", toolName: "computer", toolCallId: "repeated" });
  h.emit("context", { messages });
  assert.deepEqual(messages.map(m => images(m).length), [0, 1]);
  assert.equal(images(entry).length, 2);
  await h.call(click);
  assert.equal((await h.tasks()).length, 64);
  await assert.rejects(h.collect(ids[0]), /expired/);
  await h.turn();
});

test("receipt boundary: join through the last check, not a later independent sequence or an armed pixel watch", { timeout: 5000 }, async t => {
  const h = fixture(t);
  const listening = await h.call({ action: "watch", event: "changed", captureAfter: crop, timeoutMs: 4000 });
  assert.equal(await h.boundary(listening), undefined, "the next request can still trigger the watch");
  const first = await h.call({ ...click, captureAfter: crop, settleMs: 0 });
  const check = await h.call({ action: "waitUntil", condition: "window", title: "Editor" });
  const last = await h.call(sequence);
  const invoke = h.target.invoke;
  h.target.invoke = async (request, ...rest) => {
    if (request.action === "sequence") h.state.hold = true;
    return invoke(request, ...rest);
  };
  const notice = await h.boundary(first, check, last);
  await h.entered.promise;
  assert.equal(notice.continue, undefined);
  assert.deepEqual(receipts(notice.entries[0]).map(r => r.action), ["click", "waitUntil"]);
  assert.equal(images(notice.entries[0]).length, 1);
  assert.deepEqual(states(await h.tasks()), ["watching", "completed", "completed", "running"]);
  await h.call({ action: "unwatch", taskId: listening.details.taskId });
  h.release.resolve();
  await h.call({ action: "windows" });
  assert.deepEqual(receipts((await h.turn()).entries[0]).map(r => r.action), ["watch", "sequence"]);
  assert.equal(await h.turn(), undefined);
});

test("receipt boundary: mixed results, steering, requested continuations and plain input never wait for a capture", { timeout: 5000 }, async t => {
  const h = fixture(t);
  h.state.hold = true;
  const shot = await h.call({ ...click, captureAfter: crop, settleMs: 0 });
  const ticket = { toolName: "computer", details: shot.details };
  await h.entered.promise;
  for (const other of [{ toolName: "read" }, { toolName: "computer", details: { action: "windows" } }, { ...ticket, isError: true }]) {
    assert.equal(await h.turn(false, { toolResults: [ticket, other] }), undefined);
  }
  const context = { pendingMessages: [{ role: "user" }] };
  assert.equal(await h.turn(false, { toolResults: [ticket], context }), undefined);
  assert.equal(await h.turn(true, { context }), undefined, "a queued user message makes a tool-free turn non-final");
  assert.equal(await h.turn(false, { toolResults: [ticket], continue: true }), undefined);
  const next = await h.call(sequence);
  assert.equal(await h.boundary(next), undefined, "don't join a previous turn's checkpoint");
  const finishing = h.turn(true, { context: { pendingMessages: [{ role: "custom" }] } });
  h.release.resolve();
  assert.deepEqual(states(receipts((await finishing).entries[0])), ["completed", "completed"]);
  assert.equal(await h.turn(), undefined);
});

test("receipt boundary: failed checks and cancelled dependents arrive once without polling or replay", async t => {
  for (const args of [
    { ...click, captureAfter: crop, verifyChange: true, diffOnly: true, settleMs: 0 },
    { action: "waitUntil", condition: "changed", captureAfter: crop, diffOnly: true, timeoutMs: 100 },
    { action: "waitUntil", condition: "window", title: "Missing", timeoutMs: 50 },
    { action: "type", window, verifyText: true, text: "example" },
  ] satisfies Args[]) {
    const h = fixture(t);
    const check = await h.call(args), tail = await h.call(sequence);
    const notice = await h.boundary(check, tail);
    const [entry] = notice.entries;
    assert.deepEqual(states(receipts(entry)), [args.action === "type" ? "failed" : "unmatched", "cancelled"]);
    assert.equal(images(entry).length, 0);
    assert.equal(h.actions().includes("sequence"), false);
    assert.equal(notice.continue, undefined);
    assert.equal(await h.turn(), undefined);
  }
});

async function host(t: TestContext) {
  initTheme("dark", false);
  const d = desktop();
  const faux = fauxProvider({ tokensPerSecond: Infinity });
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsStorePath: join(dir, "models-store.json"), refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({ cacheWarming: "off", compaction: { enabled: false }, retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [pi => computer(pi, () => d.target)],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const manager = SessionManager.inMemory(dir);
  const { session } = await createAgentSession({ cwd: dir, agentDir: dir, resourceLoader, settingsManager,
    modelRuntime, model: faux.getModel(), sessionManager: manager, noTools: "builtin" });
  const errors: string[] = [];
  t.after(async () => {
    d.release.resolve();
    await session.abort();
    session.dispose();
    assert.deepEqual(errors, []);
  });
  await session.bindExtensions({ onError: e => errors.push(e.message) });
  const notices = () => manager.getBranch().filter(e => e.type === "custom_message" && e.customType === "computer-results");
  return { ...d, faux, session, notices };
}

const calls = (...args: Args[]) => fauxAssistantMessage(args.map(a => fauxToolCall("computer", a)), { stopReason: "toolUse" });

test("Pi desktop host: one-shot watch result arrives mid-sequence without waiting for an unrelated input receipt", { timeout: 10000 }, async t => {
  const h = await host(t), w = observe(h);
  h.state.hold = true;
  w.gate.resolve();
  let seen = false;
  h.faux.setResponses([
    calls(watch, sequence),
    async () => {
      await h.entered.promise;
      w.state.matched = true;
      w.state.wake();
      return fauxAssistantMessage("Waiting for state.");
    },
    () => {
      seen = receipts(h.notices()[0])[0].matched && !h.state.closes;
      h.release.resolve();
      return fauxAssistantMessage("Waiting for sequence.");
    },
    fauxAssistantMessage("Checked."),
  ]);
  await h.session.prompt("Observe the fixture.");
  assert.ok(seen);
  assert.deepEqual(h.notices().flatMap(e => receipts(e)).map(r => r.action), ["watch", "sequence"]);
  assert.equal(w.state.released, 1);
  assert.equal(h.state.closes, 1);
});

test("Pi desktop host: siblings run in source order; a read delivers one merged result on the natural turn", { timeout: 10000 }, async t => {
  const h = await host(t);
  let received = "";
  h.faux.setResponses([
    calls(click, { ...click, x: 130 }, snap, sequence, { action: "windows" }),
    ctx => { received = JSON.stringify(ctx.messages); return fauxAssistantMessage("Observed."); },
  ]);
  await h.session.prompt("Test the isolated fixture.");
  assert.equal(h.faux.state.callCount, 2);
  assert.match(received, /Computer results/);
  assert.deepEqual(h.actions(), ["status", "windows", "sequence", "status", "screenshot", "windows", "sequence", "windows"]);
  assert.deepEqual(h.requests[2].steps.map((step: any) => step.x), [80, 130]);
  assert.equal(h.notices().length, 1);
  assert.deepEqual(receipts(h.notices()[0]).map((r: any) => r.action), ["click", "click", "sequence"]);
  assert.equal(h.state.closes, 1);
});

test("Pi desktop host: each visual decision gets its PNG on the very next request, with no tasks call or extra turn", { timeout: 10000 }, async t => {
  const h = await host(t);
  h.state.hold = true;
  const received: number[] = [];
  h.faux.setResponses([
    calls({ ...click, captureAfter: crop, settleMs: 0 }),
    ctx => {
      received.push(ctx.messages.flatMap(m => Array.isArray(m.content) ? images(m) : []).length);
      return calls(click, { ...click, x: 130, captureAfter: crop, settleMs: 0 });
    },
    ctx => {
      received.push(ctx.messages.flatMap(m => Array.isArray(m.content) ? images(m) : []).length);
      return fauxAssistantMessage("Verified.");
    },
  ]);
  const run = h.session.prompt("Check the fixture twice.");
  await h.entered.promise;
  await tick();
  const before = h.faux.state.callCount;
  h.release.resolve();
  await run;
  assert.equal(before, 1, "no ticket-only model request while the click is running");
  assert.deepEqual(received, [1, 2]);
  assert.equal(h.faux.state.callCount, 3);
  assert.deepEqual(h.notices().map(e => receipts(e).length), [1, 2]);
  assert.deepEqual(h.actions().filter(a => ["click", "sequence"].includes(a)), ["click", "sequence"]);
  assert.equal(h.state.closes, 1);
});

test("Pi desktop host: a read and an independent capture let the model work during dispatch, then join once at the final boundary", { timeout: 10000 }, async t => {
  const h = await host(t);
  h.state.hold = true;
  let queued = false, received = false;
  h.faux.setResponses([
    calls({ action: "windows" }, { ...sequence, captureAfter: crop, settleMs: 0 }),
    async ctx => {
      await h.entered.promise;
      queued = JSON.stringify(ctx.messages).includes("queued") && h.notices().length === 0 && !h.state.closes;
      h.release.resolve();
      return fauxAssistantMessage("Awaiting confirmation.");
    },
    ctx => {
      received = !h.state.closes && ctx.messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === "image"));
      return fauxAssistantMessage("Verified.");
    },
  ]);
  await h.session.prompt("Run and check the fixture.");
  assert.equal(h.faux.state.callCount, 3);
  assert.ok(queued && received);
  assert.equal(h.notices().length, 1);
  assert.equal(images(h.notices()[0]).length, 1);
  assert.equal(h.state.closes, 1);
});

test("Pi desktop host: disabled and invalid prerequisites cannot silently skip ahead to a click", { timeout: 10000 }, async t => {
  const h = await host(t);
  h.faux.setResponses([
    calls({ action: "clipboard", operation: "write", text: "sample" }, click),
    calls({ ...click, durationMs: -1 }, click),
    calls({ action: "windows" }),
    fauxAssistantMessage("Stopped."),
  ]);
  await h.session.prompt("Check the failure path.");
  assert.equal(h.faux.state.callCount, 4);
  assert.deepEqual(h.actions(), ["status", "windows"]);
  assert.equal(h.notices().length, 0);
  const results = h.session.messages.filter(m => m.role === "toolResult");
  assert.deepEqual(results.map(m => m.isError), [true, true, true, true, false]);
});

test("Pi desktop host: user steering gets the next request even if a tool-free turn would normally join", { timeout: 10000 }, async t => {
  const h = await host(t);
  h.state.hold = true;
  let steered = false;
  h.faux.setResponses([
    calls(sequence),
    async () => {
      await h.entered.promise;
      await h.session.steer("Inspect the fixture now.");
      return fauxAssistantMessage("Submitted.");
    },
    ctx => {
      steered = JSON.stringify(ctx.messages.at(-1)).includes("Inspect the fixture now.") && !h.notices().length;
      h.release.resolve();
      return calls({ action: "windows" });
    },
    fauxAssistantMessage("Checked."),
  ]);
  await h.session.prompt("Start a sequence.");
  assert.ok(steered);
  assert.equal(h.faux.state.callCount, 4);
  assert.deepEqual(h.notices().flatMap(e => receipts(e)).map(r => r.action), ["sequence"]);
});

test("Pi desktop host: abort while awaiting a capture suppresses delivery and discards queued input", { timeout: 10000 }, async t => {
  const h = await host(t);
  h.state.hold = true;
  h.faux.setResponses([calls({ ...sequence, captureAfter: crop }, click)]);
  const run = h.session.prompt("Interrupt a visual check.");
  await h.entered.promise;
  await tick();
  await h.session.abort();
  await run;
  assert.equal(h.state.aborts, 1);
  assert.equal(h.state.closes, 1);
  assert.equal(h.notices().length, 0);
  assert.equal(h.faux.state.callCount, 1);
  assert.deepEqual(h.actions(), ["status", "windows", "sequence"]);
});

test("Pi desktop host: abort during the final join closes control without a continuation or stale messages", { timeout: 10000 }, async t => {
  const h = await host(t);
  h.state.hold = true;
  const final = Promise.withResolvers<void>();
  h.faux.setResponses([calls(sequence, click), () => { final.resolve(); return fauxAssistantMessage("Waiting."); }]);
  const run = h.session.prompt("Start the fixture.");
  await Promise.all([h.entered.promise, final.promise]);
  await tick();
  await h.session.abort();
  await run;
  assert.equal(h.state.aborts, 1);
  assert.equal(h.state.closes, 1);
  assert.equal(h.notices().length, 0);
  assert.equal(h.faux.state.callCount, 2);
  assert.deepEqual(h.actions(), ["status", "windows", "sequence"]);
});
