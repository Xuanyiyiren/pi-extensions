import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { getKeybindings, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createAgentSession, createBashToolDefinition, createEditToolDefinition, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES,
  DefaultResourceLoader, initTheme, isToolCallEventType, ModelRuntime, SessionManager, SettingsManager, ToolExecutionComponent,
  type ExtensionAPI, type ExtensionCommandContext, type ExtensionFactory, type ToolRendererResolver, type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import rewrite from "../extensions/rewrite/index.ts";
import { normalize, type Options } from "../extensions/rewrite/config.ts";
import { preview, SessionLogs } from "../extensions/rewrite/output.ts";
import { presentBash } from "../extensions/rewrite/display.ts";
import { searchOutput } from "../extensions/rewrite/search.ts";
import { RemoteLogs, SESSION_READ } from "../extensions/rewrite/remote.ts";
import { plan } from "../extensions/rewrite/rewrite.ts";
import { PendingEdits } from "../extensions/rewrite/retry.ts";
import { createSshRemoteExtension, DEFAULT_SSH_REMOTE_CONFIG } from "../extensions/ssh-remote/index.ts";
import type { RemoteAdapter } from "../extensions/ssh-remote/src/adapters/types.ts";
import type { SshRemoteClient } from "../extensions/ssh-remote/src/transport/client.ts";

function logRef(text: string): string {
  const match = /pi-session:\/\/rewrite\/[a-f0-9]{24}/.exec(text);
  assert.ok(match);
  return match[0];
}

test("searches run unchanged and only repeated numbered paths shrink", () => {
  const sparse = "a.ts:1:one\nb.ts:2:two\n";
  const dense = "a.ts:1:one\na.ts:2:two\n";
  for (const cmd of ["rg -n 'alpha|beta' src", "git grep -in query -- src", "grep --line-number query src/a.ts"]) {
    assert.equal(plan(cmd, "group"), undefined);
    assert.equal(plan(cmd, "compact"), undefined);
    assert.equal(searchOutput(cmd, sparse), sparse);
    assert.equal(searchOutput(cmd, dense), "a.ts:\n1:one\n2:two\n");
  }
  for (const cmd of ["rg query", "printf data | grep '^a'", "grep query | head -n 5", "rg -n --no-heading query", "git grep -n --heading query"]) {
    assert.equal(searchOutput(cmd, dense), dense);
  }
});

test("compact is opt-in and never reinterprets shell syntax or machine output", () => {
  for (const cmd of ["cargo build", "cargo check", "git status"]) {
    assert.equal(plan(cmd, "group"), undefined);
    assert.equal(plan(cmd, "off"), undefined);
  }
  assert.equal(plan("git status", "compact")?.command, "git status --short --branch");
  assert.equal(plan("cargo check -p crate-a --locked", "compact")?.command, "cargo check --quiet -p crate-a --locked");
  assert.equal(plan("cargo build --release", "compact")?.command, "cargo build --quiet --release");
  for (const cmd of [
    "rg foo | sort", "rg foo > a", "rg -n foo 2>&1", "rg foo; date", "rg x # note",
    "rg a && rg b", "rg foo $(pwd)", 'rg "$query"', "rg -n foo\nls", "rg foo src/*.ts",
    "rg -n 'incomplete", "rg --files", "rg --json foo", "rg -l foo", "rg -c foo",
    "rg -n --no-heading x", "rg --heading query", "rg -n foo <(date)", "git grep -z foo",
    "git status --porcelain", "git diff", "git log", "git status && echo ok",
    "cargo check --message-format=json", "cargo check -v", "cargo build --quiet",
    "cargo build -p", "cargo test", "cargo build --workspace --config foo", "echo git status",
  ]) assert.equal(plan(cmd, "compact"), undefined, cmd);
});

test("previews preserve UTF-8, diagnostics, and file heading boundaries", () => {
  for (const size of [512, 1024, 4096, 32768]) {
    const sample = "测试🚀".repeat(6000);
    const body = preview(sample + "\nerror[E0425] unknown name\n" + sample, size, false);
    assert.ok(Buffer.byteLength(body) <= size);
    assert.match(body, /error\[E0425\]/);
    assert.ok(!body.includes("\ufffd"));
  }
  const compressed = preview("processing data\r".repeat(4000) + "finished\n", 1000, false);
  assert.match(compressed, /repeated 3999/);
  assert.match(compressed, /finished/);
  const grouped = preview("first.ts\n" + "2:abc\n".repeat(1000) + "last.ts\n7:end", 950, true);
  assert.match(grouped, /^first.ts/);
  assert.doesNotMatch(grouped, /7:end/);
});

test("long search previews retain headings and never start a tail halfway through a path", async () => {
  const logs = new SessionLogs();
  const remote = new RemoteLogs();
  const first = Array.from({ length: 60 }, (_, i) => `${i + 1}:first-${i} xxxxxxxxxxx`);
  const last = Array.from({ length: 230 }, (_, i) => `${i + 1}:second-${i} yyyyyyyyyyy`);
  const headed = ["A.txt", ...first, "B.txt", ...last].join("\n");
  const plain = [...first.map(s => `A.txt:${s}`), ...last.map(s => `B.txt:${s}`)].join("\n");
  for (const [text, command, group] of [
    [headed, "rg --heading -n hit A.txt B.txt", true],
    [headed, "git grep --heading -n hit", false],
    [plain, "rg -n hit A.txt B.txt", true],
    [plain, "rg -n hit A.txt B.txt", false],
    [plain, "rg -n --no-heading hit A.txt B.txt", true],
  ] as const) {
    const view = await logs.format({ isError: false }, text, 4096, { command, group, remote });
    assert.ok(Buffer.byteLength(view.text) <= 4096);
    assert.match(view.text, /A\.txt/);
    assert.match(view.text, /B\.txt/);
    assert.match(view.text, /second-0 /);
    if (text === plain && !view.grouped) {
      for (const line of view.text.split("\n").slice(1, -1)) assert.match(line, /^[AB]\.txt:\d+:/);
    }
    assert.doesNotMatch(view.text, /second-229 /);
    assert.equal(remote.read({ path: logRef(view.text) }), text);
  }
});

test("logs are private, recoverable and session-scoped, with safe write fallback", async t => {
  const root = mkdtempSync(join(tmpdir(), "rewrite-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const logs = new SessionLogs(root);
  const event = { isError: true, structuredContent: { exit_code: 7 } };
  const original = "a".repeat(4000) + "\nfatal: broken\n" + "b".repeat(4500);
  const view = await logs.format(event, original, 1024);
  assert.ok(Buffer.byteLength(view.text) <= 1024);
  assert.match(view.text, /exit=7/);
  assert.match(view.text, /fatal: broken/);
  const file = JSON.parse(view.text.match(/"[^\n]+?output\.log"/)![0]) as string;
  assert.equal(readFileSync(file, "utf8"), original);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  const piLog = join(root, "existing.log");
  writeFileSync(piLog, "owned by Pi");
  const native = await logs.format({ ...event, details: { fullOutputPath: piLog } }, original, 1024);
  assert.ok(native.text.includes(JSON.stringify(piLog)));
  await logs.close();
  assert.ok(!existsSync(file));
  assert.ok(existsSync(piLog));
  const fallback = await new SessionLogs(piLog).format(event, original, 1024);
  assert.ok(fallback.storageFailed);
  assert.equal(fallback.text, original);
});

test("/99settings owns live configuration, /rewrite only reports and resets counters", async t => {
  initTheme("dark", false);
  const home = mkdtempSync(join(tmpdir(), "rewrite-config-"));
  const saved = process.env.PI_CODING_AGENT_DIR;
  const envMode = process.env.PI_REWRITE;
  process.env.PI_CODING_AGENT_DIR = home;
  process.env.PI_REWRITE = "off"; // No hidden session override of the menu.
  const config = join(home, "99extensions.json");
  writeFileSync(config, '{"other":{"keep":true},"rewrite":{"readKiB":1}}');
  const events = new Map<string, Function[]>();
  const commands = new Map<string, { handler: Function; getArgumentCompletions: Function }>();
  const on = (name: string, fn: Function) => events.set(name, [...events.get(name) ?? [], fn]);
  const emit = async (name: string, event: unknown) => {
    let result;
    for (const fn of events.get(name) ?? []) result = await fn(event);
    return result;
  };
  t.after(async () => {
    await emit("session_shutdown", {});
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
    if (envMode === undefined) delete process.env.PI_REWRITE;
    else process.env.PI_REWRITE = envMode;
    rmSync(home, { recursive: true, force: true });
  });
  let renderer!: ToolRendererResolver;
  const api = { on, events: { on }, registerCommand: commands.set.bind(commands),
    registerToolRenderer: (resolver: ToolRendererResolver) => { renderer = resolver; },
  } as unknown as ExtensionAPI;
  rewrite(api);
  let notification = "";
  const ctx = { mode: "tui", ui: {
    theme: { bold: (text: string) => `bold:${text}`, fg: (color: string, text: string) => `${color}:${text}` },
    notify: (s: string) => { notification = s; },
  } };
  const { handler, getArgumentCompletions } = commands.get("rewrite")!;
  const command = (value = "") => handler(value, ctx);
  assert.deepEqual([...commands.keys()], ["99settings", "rewrite"]);
  const choices = getArgumentCompletions("");
  assert.deepEqual(choices.map(({ value }: { value: string }) => value), ["stats", "reset"]);
  assert.equal(getArgumentCompletions(" re")[0].value, "reset");
  assert.equal(getArgumentCompletions("co"), null);
  assert.equal(getArgumentCompletions("reset"), null);
  assert.equal(getArgumentCompletions("group x"), null);
  assert.equal(notification, "");
  const call = async (id: string, nested = false) => {
    const event = { toolName: "bash", type: "tool_call", toolCallId: id,
      parentToolCallId: nested ? "parent" : undefined, input: {command: "git status", timeout: 15} };
    await emit("tool_call", event);
    assert.equal(event.input.timeout, 15);
    return event;
  };
  assert.deepEqual(normalize({ mode: "bad", limitKiB: -5, editRetry: "guess" }),
    { mode: "group", limitKiB: 4, editRetry: true });
  await command();
  assert.equal(notification, "Rewrite · Grouped · 4 KiB\nNo Bash results yet.");
  await command("compact");
  assert.match(notification, /\/99settings → Rewrite/);
  assert.equal((await call("unchanged")).input.command, "git status");
  await commands.get("99settings")!.handler("", { mode: "tui", ui: {
    custom: async (factory: Parameters<ExtensionCommandContext["ui"]["custom"]>[0]) => {
      const menu = await factory({ requestRender() {} } as TUI,
        { fg: (_color: string, text: string) => text, bold: (text: string) => text } as never,
        getKeybindings() as Parameters<typeof factory>[2], () => {});
      const view = () => stripVTControlCharacters(menu.render(40).join("\n"));
      menu.handleInput!("rewrite");
      assert.match(view(), /Bash mode\s+Grouped/);
      assert.match(view(), /Preview size\s+4 KiB/);
      for (const label of ["Compact", "Preview only", "Off", "Grouped", "Compact"]) {
        menu.handleInput!("\r");
        assert.ok(view().includes(label));
      }
      menu.handleInput!("\x1b[B");
      menu.handleInput!("\r");
      assert.match(view(), /Preview size\s+8 KiB/);
      assert.match(view(), /Edit retry\s+On/);
      menu.handleInput!("\x1b[B");
      menu.handleInput!("\r");
      assert.match(view(), /Edit retry\s+Off/);
      menu.handleInput!("\x1b");
    },
  } });
  const savedOptions = () => JSON.parse(readFileSync(config, "utf8"));
  assert.deepEqual(savedOptions(), { other: { keep: true }, rewrite: { mode: "compact", limitKiB: 8, editRetry: false } });
  const key = Symbol.for("@99percentpeople/pi-shared-settings/registry-v1");
  const section = (globalThis as any)[key].sections.get("rewrite");
  assert.deepEqual(section.settings().map(({ id }: { id: string }) => id), ["mode", "limitKiB", "editRetry"]);
  section.onChange("limitKiB", "2 KiB", ctx);
  assert.deepEqual(savedOptions().rewrite, { mode: "compact", limitKiB: 2, editRetry: false });
  const first = await call("first");
  assert.equal(first.input.command, "git status --short --branch");
  assert.equal((await call("nested", true)).input.command, "git status");
  section.onChange("mode", "Off", ctx);
  assert.equal((await call("second")).input.command, "git status");
  const data = { exit_code: 1 };
  const result = await emit("tool_result", { ...first, content: [{type:"text",text:"x".repeat(4200)}], structuredContent:data, isError:true });
  assert.equal(result.structuredContent, data);
  assert.ok(Buffer.byteLength(result.content[0].text) <= 2048);
  assert.match(result.content[0].text, /^\[exit=1 · Preview · git status --short --branch · read "/);
  assert.equal(renderer, presentBash);
  await emit("tool_execution_end", first);
  await command("stats");
  assert.match(notification, /^Rewrite · Off\nBash +1 result\nText +4.1 KiB → 2 KiB/);
  assert.match(notification, /1 previewed · 1 rewritten/);
  assert.doesNotMatch(notification, /0 grouped|Log failures|saved|\x1b/);
  section.onChange("mode", "Compact", ctx);
  await emit("ssh-remote:environment", {action:"connect", status:"succeeded"});
  assert.equal((await call("remote")).input.command, "git status");
  await command();
  assert.match(notification, /SSH previews unavailable/);
  await emit("ssh-remote:environment", {action:"exit", status:"succeeded"});
  assert.equal((await call("back")).input.command, "git status --short --branch");
  await emit("ssh-remote:environment", {action:"connect",status:"succeeded",sessionReadV1:true});
  const remote = await call("remote-ok");
  assert.equal(remote.input.command, "git status");
  const log = "line\n".repeat(1500);
  const reply = await emit("tool_result", {...remote, content:[{type:"text",text:log}], isError:false});
  const path = reply.content[0].text.match(/pi-session:\/\/rewrite\/[a-f0-9]{24}/)[0];
  assert.doesNotMatch(reply.content[0].text, /output\.log/);
  let portion: string | undefined;
  const query = {path, offset: 1500, limit: 2, respond: (text: string) => { portion = text; }};
  await emit(SESSION_READ, query);
  assert.equal(portion,"line\n");
  await command();
  assert.match(notification, /2 results · 1 SSH/);
  await command("reset");
  assert.equal(notification, "Rewrite statistics cleared.");
  assert.deepEqual(savedOptions().rewrite, { mode: "compact", limitKiB: 2, editRetry: false });
  portion = undefined;
  await emit(SESSION_READ, query);
  assert.equal(portion, "line\n");
  for (const target of ["source.ts", path]) {
    const read = { toolName: "read", toolCallId: "direct", input: { path: target, offset: 5, limit: 1500 } };
    await emit("tool_call", read);
    assert.equal(await emit("tool_result", { ...read, content: [{ type: "text", text: log }], structuredContent: log }), undefined);
    await emit("tool_execution_end", read);
  }
  await command("stats");
  assert.equal(notification, "Rewrite · Compact · 2 KiB · SSH\nNo Bash results yet.");
  const late = await call("in-flight");
  await emit("ssh-remote:environment",{action:"disconnect",status:"failed"});
  portion=undefined;
  await emit(SESSION_READ,query);
  assert.equal(portion,undefined);
  await emit("ssh-remote:environment",{action:"connect",status:"succeeded",sessionReadV1:true});
  await emit(SESSION_READ,query);
  assert.equal(portion,undefined);
  assert.equal(await emit("tool_result", { ...late, content: [{ type: "text", text: log }] }), undefined);
});

test("Pi shell rows keep the file heading on narrow screens and reveal the log once on expansion", () => {
  initTheme("dark", false);
  const dir = "/local/workspace";
  const base = createBashToolDefinition(dir) as ToolRenderers;
  assert.equal(presentBash("read", () => base), base);
  assert.equal(presentBash("bash", () => undefined), undefined);
  const renderers = presentBash("bash", () => base);
  const row = new ToolExecutionComponent("bash", "test", { command: "rg -n item" }, {}, renderers, { requestRender() {} } as TUI, dir);
  const path = "/local/workspace/output.log";
  const header = `[Preview · read "${path}"]\n`;
  const body = "src/file.ts:\n1:item\n2:" + "示例".repeat(120) + "\n3:item\n4:item\n5:item\n";
  const render = (width = 36) => stripVTControlCharacters(row.render(width).join("\n"));
  for (const preview of [true, false]) {
    const details = preview ? {
      fullOutputPath: path, truncation: { truncated: true, outputLines: 400 },
      rewriteView: { title: "Preview", search: true },
    } : { rewriteView: "grouped" };
    const result = { content: [{ type: "text", text: (preview ? header : "") + body }], details, isError: false, durationMs: 1200 };
    const original = structuredClone(result);
    row.updateResult(result);
    assert.match(render(), /src\/file\.ts:/);
    assert.doesNotMatch(render(), /output\.log|Truncated:/);
    row.setExpanded(true);
    assert.match(render(), /5:item/);
    assert.equal(render(100).split(path).length - 1, preview ? 1 : 0);
    row.setExpanded(false);
    assert.match(render(), /Took 1.2s/);
    assert.deepEqual(result, original);
  }
  // A command printing a lookalike notice must not trigger custom rendering.
  row.updateResult({ content: [{ type: "text", text: header + "untouched" }], isError: false });
  assert.match(render(100), /output\.log/);
});

async function host(t: TestContext, extensionFactories: ExtensionFactory[], options: Partial<Options> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rewrite-host-"));
  const temp = process.platform === "win32" ? "TEMP" : "TMPDIR";
  const original = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, [temp]: process.env[temp] };
  Object.assign(process.env, { PI_CODING_AGENT_DIR: dir, [temp]: dir });
  writeFileSync(join(dir, "99extensions.json"), JSON.stringify({ rewrite: { limitKiB: 1, readKiB: 1, ...options } }));
  initTheme("dark", false);
  const faux = fauxProvider({ tokensPerSecond: Infinity });
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsPath: null,
    modelsStorePath: join(dir, "models-store.json"), allowModelNetwork: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({ cacheWarming: "off", compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir, agentDir: dir, settingsManager, noExtensions: true, noSkills: true,
    noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories,
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const { session } = await createAgentSession({
    cwd: dir, agentDir: dir, modelRuntime, model: faux.getModel(), resourceLoader,
    settingsManager, sessionManager: SessionManager.inMemory(dir),
  });
  const errors: unknown[] = [];
  t.after(async () => {
    try {
      await session.abort();
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
      await modelRuntime.dispose();
      assert.deepEqual(errors, []);
    } finally {
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
  await session.bindExtensions({ onError: event => errors.push(event) });
  async function run(...calls: ReturnType<typeof fauxToolCall>[]) {
    const start = session.messages.length;
    faux.setResponses([fauxAssistantMessage(calls, { stopReason: "toolUse" }), fauxAssistantMessage("Done.")]);
    await session.prompt("Check the samples.");
    return session.messages.slice(start).filter(m => m.role === "toolResult");
  }
  return { dir, faux, run, session };
}

test("Pi host: read keeps the whole native result, including Pi's own range notice", async t => {
  const { dir, run, faux } = await host(t, [rewrite]);
  const rows = Array.from({ length: 2400 }, (_, i) => `row-${i + 1}`.padEnd(99, "x"));
  const sample = rows.slice(0, 480).join("\n");
  writeFileSync(join(dir, "sample.txt"), sample);
  writeFileSync(join(dir, "large.txt"), rows.join("\n"));
  const results = await run(
    fauxToolCall("read", { path: "sample.txt" }),
    fauxToolCall("read", { path: "large.txt", offset: 101, limit: 1500 }),
  );
  assert.equal(faux.state.callCount, 2);
  assert.deepEqual(results[0].content, [{ type: "text", text: sample }]);
  assert.deepEqual(results[1].content, [{ type: "text", text: rows.slice(100, 612).join("\n") +
    "\n\n[Showing lines 101-612 of 2400 (50.0KB limit). Use offset=613 to continue.]" }]);
});

const replace = (oldText: string, newText: string) => ({ oldText, newText });
const retryId = (result: { content: { type: string; text?: string }[]; isError: boolean }) => {
  const text = result.content[0]?.text ?? "";
  assert.equal(result.isError, true, text);
  const id = /retry="([a-f0-9]{16})"/.exec(text)?.[1];
  assert.ok(id, text);
  return id;
};

test("retry store: field updates, disambiguation, validation, bounds and expiry", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const store = new PendingEdits();
  const path = "sample.ts";
  const original = [replace("a\r\nb", "c"), replace("left", "right")];
  const save = () => store.save(path, original, "target", "version")!;
  const retry = save();
  const expand = (edits: Parameters<typeof store.expand>[0]["edits"]) => store.expand({ path, retry, edits }).edits;
  assert.deepEqual(expand([{ index: 1, newText: "" }, { index: 0, oldText: "x\na\nb\ny" }]),
    [replace("x\na\nb\ny", "x\nc\ny"), replace("left", "")]);
  assert.deepEqual(expand([{ index: 1, oldText: "side" }]), [original[0], replace("side", "right")]);
  for (const invalid of [[], [{ index: 0 }], [{ oldText: "x" }], [{ index: 1, oldText: "left left" }],
    [{ index: 1, oldText: "header\nchanged" }],
    [{ index: 2, newText: "x" }], [{ index: -1, newText: "x" }], [{ index: 0, newText: "x" }, { index: 0, newText: "y" }]]) {
    assert.throws(() => expand(invalid));
  }
  assert.throws(() => store.take(retry, "other.ts"));
  assert.deepEqual(store.take(retry, path).edits, original);
  assert.throws(() => store.take(retry, path));
  assert.equal(store.save(path, Array(257).fill(original[0]), "target", "v"), undefined);
  assert.equal(store.save(path, [replace("x", "界".repeat(180000))], "target", "v"), undefined);
  const ids = Array.from({ length: 9 }, save);
  assert.throws(() => store.take(ids[0], path));
  t.mock.timers.tick(299999);
  assert.deepEqual(store.take(ids[1], path).edits, original);
  t.mock.timers.tick(1);
  assert.equal(store.available, false);
  assert.throws(() => store.take(ids[2], path));
});

test("Pi host: expose retry only after failure, merge before permissions, keep the transcript incremental", async t => {
  const seen: unknown[] = [];
  const observe: ExtensionFactory = pi => {
    pi.on("tool_call", event => { if (event.toolName === "edit") seen.push(structuredClone(event.input)); });
  };
  const { dir, session, faux } = await host(t, [observe, rewrite], { mode: "off" });
  const path = "sample.ts";
  const file = join(dir, path);
  const original = "\uFEFFif (ready) {\r\n\treturn 1;\r\n}\r\nreturn 1;\r\nconst  n = 2;\r\nend=0;\n";
  writeFileSync(file, original);
  const edits = [replace("return 1;", "return 2;"), replace("const n=2;", "const  n = 3;"), replace("end=0", "end=1")];
  const changes = [{ index: 0, oldText: "if (ready) {\n\treturn 1;", newText: null }, { index: 1, oldText: "const  n = 2;", newText: null }];
  const schemas: boolean[] = [];
  const inspect = (messages: { role: string }[]) => {
    const edit = getCurrentTools(messages).find(tool => tool.name === "edit");
    schemas.push(!!(edit?.parameters as { properties?: { retry?: object } })?.properties?.retry);
  };
  let intermediate: string | undefined;
  faux.setResponses([
    ctx => {
      inspect(ctx.messages);
      return fauxAssistantMessage([fauxToolCall("edit", { path, edits })], { stopReason: "toolUse" });
    },
    ctx => {
      inspect(ctx.messages);
      intermediate = readFileSync(file, "utf8");
      const failure = ctx.messages.findLast(m => m.role === "toolResult")!;
      const retry = retryId(failure);
      return fauxAssistantMessage([fauxToolCall("edit", { path, retry, edits: changes })], { stopReason: "toolUse" });
    },
    ctx => { inspect(ctx.messages); return fauxAssistantMessage("Done."); },
  ]);
  await session.prompt("Update the sample.");
  const [failure, result] = session.messages.filter(m => m.role === "toolResult");
  assert.equal(intermediate, original);
  assert.match(JSON.stringify(failure.content), /edits\[0\].*2 locations.*lines 2, 4/);
  assert.deepEqual(schemas, [false, true, false]);
  assert.equal(faux.state.callCount, 3);
  const retry = retryId(failure);
  assert.deepEqual(seen, [{ path, edits }, { path, retry, edits: [
    replace("if (ready) {\n\treturn 1;", "if (ready) {\n\treturn 2;"), replace("const  n = 2;", "const  n = 3;"), edits[2],
  ] }]);
  const delta = session.messages.filter(m => m.role === "assistant")[1].content[0];
  assert.ok(delta.type === "toolCall");
  assert.deepEqual(delta.arguments, { path, retry, edits: changes });
  assert.deepEqual(result.content, [{ type: "text", text: "Successfully replaced 3 block(s) in sample.ts." }]);
  const details = result.details;
  assert.ok(details && typeof details === "object" && "firstChangedLine" in details &&
    "diff" in details && typeof details.diff === "string" && "patch" in details && typeof details.patch === "string");
  assert.equal(details.firstChangedLine, 2);
  assert.match(details.diff, /return 2;/);
  assert.match(details.patch, /\+const  n = 3;/);
  assert.equal(readFileSync(file, "utf8"), original.replace("return 1;", "return 2;").replace("n = 2", "n = 3").replace("end=0", "end=1"));
});

test("Pi host: disambiguation cannot silently delete a changed same-line condition", async t => {
  const { dir, run } = await host(t, [rewrite]);
  const path = "sample.ts", file = join(dir, path);
  const original = "if (a) return 1;\nif (b) return 1;\nif (c) return  1;\n";
  writeFileSync(file, original);
  const retry = retryId((await run(fauxToolCall("edit", { path, edits: [replace("return 1;", "return 2;")] })))[0]);
  const correction = { index: 0, oldText: "if (c) return  1;" };
  const [unsafe] = await run(fauxToolCall("edit", { path, retry, edits: [correction] }));
  assert.equal(unsafe.isError, true);
  assert.match(JSON.stringify(unsafe.content), /include newText explicitly/);
  assert.equal(readFileSync(file, "utf8"), original);
  const [safe] = await run(fauxToolCall("edit", { path, retry, edits: [{ ...correction, newText: "if (c) return 2;" }] }));
  assert.equal(safe.isError, false);
  assert.equal(readFileSync(file, "utf8"), original.replace("return  1;", "return 2;"));
});

test("Pi host: successive corrections recheck retained edits and rotate the retry ID without partial writes", async t => {
  const { dir, run } = await host(t, [rewrite]);
  const path = "sample.ts", file = join(dir, path);
  const original = "let  a = 1;\n\treturn a;\nlast;\n";
  writeFileSync(file, original);
  const edit = async (args: Record<string, unknown>) => (await run(fauxToolCall("edit", { path, ...args })))[0];
  const first = await edit({ edits: [replace("let a=1;", "let  a = 2;"), replace("  return a;", "\treturn a+1;"), replace("last", "done")] });
  assert.match(JSON.stringify(first.content), /edits\[0\] not found/);
  const retry = retryId(first);
  const changes = [{ index: 0, oldText: "let  a = 1;" }];
  for (const args of [{ edits: changes }, { retry, edits: [...changes, ...changes] }, { retry, edits: [{ index: 3, newText: "oops" }] },
    { retry, edits: [{ index: 0, oldText: "abc", typo: "x" }] }, { retry, edits: changes, path: "other.ts" }]) {
    assert.equal((await edit(args)).isError, true);
  }
  const second = await edit({ retry, edits: changes });
  assert.match(JSON.stringify(second.content), /edits\[1\] not found/);
  const next = retryId(second);
  assert.notEqual(next, retry);
  assert.equal((await edit({ retry, edits: changes })).isError, true);
  const overlap = await edit({ retry: next, edits: [{ index: 1, ...replace("a = 1;", "b") }] });
  assert.match(JSON.stringify(overlap.content), /edits\[0\] and edits\[1\] overlap/);
  assert.equal(readFileSync(file, "utf8"), original);
  const last = { retry: retryId(overlap), edits: [{ index: 1, ...replace("return a;", "return a+1;") }] };
  assert.equal((await edit(last)).isError, false);
  assert.equal(readFileSync(file, "utf8"), "let  a = 2;\n\treturn a+1;\ndone;\n");
  writeFileSync(file, original);
  assert.equal((await edit(last)).isError, true);
  assert.equal(readFileSync(file, "utf8"), original);
});

test("Pi host: retry invalidation covers content, symlink target and live settings", async t => {
  const { dir, session, run } = await host(t, [rewrite], { editRetry: false });
  const path = "sample.ts", file = join(dir, path);
  const original = "alpha beta";
  writeFileSync(file, original);
  const attempt = async () => (await run(fauxToolCall("edit", { path, edits: [replace("alpha", "A"), replace("oops", "B")] })))[0];
  const fix = async (retry: string) => (await run(fauxToolCall("edit", { path, retry, edits: [{ index: 1, ...replace("beta", "B") }] })))[0];
  const section = (globalThis as any)[Symbol.for("@99percentpeople/pi-shared-settings/registry-v1")].sections.get("rewrite");
  const change = (value: string) => section.onChange("editRetry", value, session.extensionRunner.createContext());
  assert.doesNotMatch(JSON.stringify((await attempt()).content), /retry=/);
  assert.equal((await fix("stale")).isError, true);
  change("On");
  const old = retryId(await attempt());
  writeFileSync(file, original + "!");
  assert.match(JSON.stringify((await fix(old)).content), /no longer matches/);
  assert.equal(readFileSync(file, "utf8"), original + "!");
  writeFileSync(file, original);
  assert.equal((await fix(old)).isError, true);
  const disabled = retryId(await attempt());
  change("Off");
  assert.equal((await fix(disabled)).isError, true);
  assert.doesNotMatch(JSON.stringify((await attempt()).content), /retry=/);
  change("On");
  assert.equal((await fix(disabled)).isError, true);
  if (process.platform !== "win32") {
    const retry = retryId(await attempt());
    rmSync(file);
    writeFileSync(join(dir, "other.ts"), original);
    symlinkSync("other.ts", file);
    assert.equal((await fix(retry)).isError, true);
    assert.equal(readFileSync(file, "utf8"), original);
  }
});

test("Pi host: native exact and fuzzy matches take priority; queued edits see the latest file", async t => {
  const { dir, run } = await host(t, [rewrite]);
  const path = "code.ts";
  const file = join(dir, path);
  const original = 'let n=1;\nlet n = 1;\nlet label = “old”;\nlet label="old";\n\treturn n;\n';
  writeFileSync(file, original);
  const edit = (a: string, b: string) => fauxToolCall("edit", { path, edits: [replace(a, b)] });
  const results = await run(edit("let n=1;", "let n=2;"), edit('let label = "old";', 'let label = "new";'),
    edit("\treturn n;", "\treturn count;"), edit("\treturn count;", "\treturn total;"));
  assert.deepEqual(results.map(r => r.isError), [false, false, false, false]);
  assert.equal(readFileSync(file, "utf8"), original.replace("n=1", "n=2").replace("“old”", '"new"').replace("return n", "return total"));
  if (process.platform !== "win32") {
    const alias = "it's.ts", target = "it’s.ts";
    writeFileSync(join(dir, target), "\treturn n;");
    const call = () => fauxToolCall("edit", { path: alias, edits: [replace("\treturn n;", "\treturn total;")] });
    symlinkSync("missing.ts", join(dir, alias));
    assert.equal((await run(call()))[0].isError, true);
    assert.equal(readFileSync(join(dir, target), "utf8"), "\treturn n;");
    rmSync(join(dir, alias));
    assert.equal((await run(call()))[0].isError, false);
    assert.equal(readFileSync(join(dir, target), "utf8"), "\treturn total;");
  }
});

const relay: ExtensionFactory = pi => pi.registerTool({
  name: "relay", label: "Relay", description: "Nested edit", parameters: createEditToolDefinition("/local/workspace").parameters,
  async execute(_id, args, _signal, _update, ctx) {
    const { result, isError } = await ctx.executeTool("edit", args);
    return { ...result, isError };
  },
});

test("Pi host: edit permissions, inactive tools and nested calls retain native behavior", async t => {
  const guard: ExtensionFactory = pi => {
    pi.on("tool_call", event => {
      if (event.toolName === "edit" && event.input.path === "blocked.ts") return { block: true, reason: "denied" };
    });
  };
  const { dir, run, session } = await host(t, [rewrite, guard, relay]);
  const original = "\treturn 1;";
  for (const name of ["blocked.ts", "nested.ts"]) writeFileSync(join(dir, name), original);
  session.setActiveToolsByName(["read"]);
  await run(fauxToolCall("read", { path: "nested.ts" }));
  assert.deepEqual(session.getActiveToolNames(), ["read"]);
  session.setActiveToolsByName(["edit", "relay"]);
  const edits = [replace("  return 1;", "  return 2;")];
  const [blocked, nested] = await run(fauxToolCall("edit", { path: "blocked.ts", edits }), fauxToolCall("relay", { path: "nested.ts", edits }));
  assert.match(JSON.stringify(blocked.content), /denied/);
  assert.match(JSON.stringify(nested.content), /Could not find/);
  assert.doesNotMatch(JSON.stringify([blocked.content, nested.content]), /retry=/);
  for (const name of ["blocked.ts", "nested.ts"]) assert.equal(readFileSync(join(dir, name), "utf8"), original);
});

test("Pi host: a guard can deny an omitted block; nested retries and malformed fresh edits cannot execute", async t => {
  let deny = false;
  const guard: ExtensionFactory = pi => {
    pi.on("tool_call", e => {
      if (deny && isToolCallEventType("edit", e) && e.input.edits.some(edit => edit.newText === "protected")) {
        return { block: true, reason: "retained edit denied" };
      }
    });
  };
  const { run, dir } = await host(t, [guard, rewrite, relay]);
  const path = "sample.ts", file = join(dir, path);
  writeFileSync(file, "first second");
  const [failure] = await run(fauxToolCall("edit", { path, edits: [replace("first", "protected"), replace("missing", "changed")] }));
  const correction = { path, retry: retryId(failure), edits: [{ index: 1, ...replace("second", "changed") }] };
  deny = true;
  const [rejected] = await run(fauxToolCall("edit", correction));
  assert.match(JSON.stringify(rejected.content), /retained edit denied/);
  assert.doesNotMatch(JSON.stringify(rejected.content), /retry=/);
  deny = false;
  const invalid = await run(fauxToolCall("relay", correction), fauxToolCall("edit", { path, edits: { oldText: "first" } }),
    fauxToolCall("edit", { path, edits: [{ index: 1, ...replace("second", "oops") }] }));
  assert.ok(invalid.every(r => r.isError && !JSON.stringify(r.content).includes("retry=")));
  assert.equal(readFileSync(file, "utf8"), "first second");
  assert.equal((await run(fauxToolCall("edit", correction)))[0].isError, false);
  assert.equal(readFileSync(file, "utf8"), "protected changed");
});

test("Pi host: Rewrite leaves another extension's edit policy in place", async t => {
  const custom: ExtensionFactory = pi => pi.registerTool({
    ...createEditToolDefinition("/local/workspace"),
    async execute() { return { content: [{ type: "text", text: "custom edit" }], details: undefined }; },
  });
  const { run } = await host(t, [rewrite, custom]);
  const [out] = await run(fauxToolCall("edit", { path: "sample.ts", edits: [replace("a", "b")] }));
  assert.deepEqual(out.content, [{ type: "text", text: "custom edit" }]);
});

function simulatedSsh(adapter: Partial<RemoteAdapter>, aiControlTools = false): ExtensionFactory {
  return createSshRemoteExtension({
    loadConfig: () => ({ ...DEFAULT_SSH_REMOTE_CONFIG, aiControlTools }),
    createClient: options => ({ options, transport: "openssh", dispose: async () => {} }) as SshRemoteClient,
    selectRemote: async () => ({
      workspace: { platform: "unix", shell: "bash", cwd: "/srv/project", home: "/home/deploy" },
      adapter: adapter as RemoteAdapter,
    }),
  });
}

test("Pi host: cancellation during SSH read stops fresh and retried batches without offering another ID", async t => {
  let cancel = true, writes = 0;
  const ssh = simulatedSsh({
    platform: "unix", shell: "bash", mapCwd: () => "/srv/project", runShell: async () => 1,
    toToolPath: p => join("/", "__pi_ssh_remote_unix__", "root", p),
    async access() {},
    async readFile(_path, signal) {
      if (cancel) {
        session.agent.abort();
        assert.ok(signal?.aborted);
      }
      return Buffer.from("first second");
    },
    async writeFile() { writes++; },
  });
  const { run, session } = await host(t, [rewrite, ssh]);
  await session.prompt("/ssh connect devbox");
  const path = "sample.ts";
  const start = async () => (await run(fauxToolCall("edit", { path, edits: [replace("first", "one"), replace("missing", "two")] })))[0];
  const aborted = await start();
  assert.match(JSON.stringify(aborted.content), /aborted/i);
  assert.doesNotMatch(JSON.stringify(aborted.content), /retry=/);
  cancel = false;
  const retry = retryId(await start());
  const correct = async () => (await run(fauxToolCall("edit", { path, retry, edits: [{ index: 1, oldText: "second" }] })))[0];
  cancel = true;
  const cancelledRetry = await correct();
  assert.match(JSON.stringify(cancelledRetry.content), /aborted/i);
  assert.doesNotMatch(JSON.stringify(cancelledRetry.content), /retry=/);
  cancel = false;
  assert.equal((await correct()).isError, true);
  assert.equal(writes, 0);
});

test("Pi host: SSH access/read errors and an unconfirmed write never issue a retry or replay the write", async t => {
  let mode = "deny", remote = "first second", writes = 0;
  const ssh = simulatedSsh({
    platform: "unix", shell: "bash", mapCwd: () => "/srv/project", runShell: async () => 1,
    toToolPath: p => join("/", "__pi_ssh_remote_unix__", "root", p),
    async access() { if (mode === "deny") throw new Error("denied"); },
    async readFile() {
      if (mode === "read") throw new Error("Could not find the exact text in transport");
      return Buffer.from(remote);
    },
    async writeFile(_path, content) {
      remote = content.toString();
      writes++;
      throw new Error("Could not find the exact text in write acknowledgement");
    },
  });
  const { run, session } = await host(t, [rewrite, ssh]);
  await session.prompt("/ssh connect devbox");
  const path = "sample.ts";
  const attempt = async () => (await run(fauxToolCall("edit", { path, edits: [replace("first", "one"), replace("missing", "two")] })))[0];
  for (mode of ["deny", "read"]) {
    const result = await attempt();
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result.content), /retry=/);
  }
  mode = "write";
  const retry = retryId(await attempt());
  const fix = async () => (await run(fauxToolCall("edit", { path, retry, edits: [{ index: 1, oldText: "second" }] })))[0];
  const result = await fix();
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /write acknowledgement/);
  assert.doesNotMatch(JSON.stringify(result.content), /retry=/);
  assert.equal(remote, "one two");
  assert.equal((await fix()).isError, true);
  assert.equal(writes, 1);
});

for (const sshFirst of [true, false]) {
  test(`Pi host: SSH ${sshFirst ? "before" : "after"} Rewrite edits one snapshot through the active adapter`, async t => {
    const path = "sample.ts";
    const initial = "let  a = 1;\r\n\treturn a;\r\n";
    const expected = "let  a = 2;\r\n\treturn a + 1;\r\n";
    let remote = initial;
    const ops: string[] = [];
    const ssh = simulatedSsh({
      platform: "unix", shell: "bash", mapCwd: () => "/srv/project", runShell: async () => 1,
      toToolPath: p => join("/", "__pi_ssh_remote_unix__", "root", p),
      async access(p, mode) { assert.match(p, /__pi_ssh_remote_unix__/); ops.push(`access:${mode}`); },
      async readFile(p) { assert.ok(p.endsWith(path)); ops.push("read"); return Buffer.from(remote); },
      async writeFile(p, data) { assert.ok(p.endsWith(path)); ops.push("write"); remote = data.toString(); },
    }, sshFirst);
    const { run, dir, session } = await host(t, sshFirst ? [ssh, rewrite] : [rewrite, ssh]);
    const file = join(dir, path);
    const fail = async () => retryId((await run(fauxToolCall("edit", { path, edits: [
      replace("let  a = 1;", "let  a = 2;"), replace("return count;", "return a + 1;"),
    ] })))[0]);
    const fix = (retry: string) => fauxToolCall("edit", { path, retry, edits: [{ index: 1, ...replace("return a;", "return a + 1;") }] });
    writeFileSync(file, initial);
    const local = await fail();
    await session.prompt("/ssh connect devbox");
    assert.equal((await run(fix(local)))[0].isError, true);
    assert.deepEqual(ops, []);
    const retry = await fail();
    assert.deepEqual(ops.splice(0), ["access:write", "read"]);
    assert.equal(remote, initial);
    const results = await run(fix(retry), fix(retry));
    assert.deepEqual(results.map(r => r.isError), [false, true]);
    assert.doesNotMatch(JSON.stringify(results), /__pi_ssh_remote_unix__/);
    assert.deepEqual(ops.splice(0), ["access:write", "read", "write"]);
    assert.equal(remote, expected);
    remote = initial;
    const stale = await fail();
    remote += "// changed";
    assert.equal((await run(fix(stale)))[0].isError, true);
    assert.deepEqual(ops.splice(0), ["access:write", "read", "access:write", "read"]);
    remote = initial;
    const disconnected = await fail();
    await session.prompt("/ssh exit");
    assert.equal((await run(fix(disconnected)))[0].isError, true);
    assert.equal(readFileSync(file, "utf8"), initial);
    assert.equal((await run(fix(await fail())))[0].isError, false);
    assert.equal(readFileSync(file, "utf8"), expected);
    assert.deepEqual(ops, ["access:write", "read"]);
  });

  test(`Pi host: SSH ${sshFirst ? "before" : "after"} Rewrite keeps logs bounded and marks thrown timeouts`, async t => {
    const commands: string[] = [];
    const adapter: Partial<RemoteAdapter> = {
      platform: "unix", shell: "bash", mapCwd: () => "/srv/project",
      async runShell(command, _cwd, options) {
        if (command.includes("branch --show-current")) return 1;
        commands.push(command);
        if (command === "git status") {
          options?.onStdout?.(Buffer.from("漢字🚀".repeat(65536)));
          return 0;
        }
        options?.onStdout?.(Buffer.from("row".padEnd(99, "x").concat("\n").repeat(1600)));
        throw new Error("timeout:1");
      },
    };
    const ssh = simulatedSsh(adapter);
    const { dir, session, run } = await host(t, sshFirst ? [ssh, rewrite] : [rewrite, ssh], { mode: "compact" });
    await session.prompt("/ssh connect devbox");
    const [full, timeout] = await run(fauxToolCall("bash", { command: "git status" }), fauxToolCall("bash", { command: "report", timeout: 1 }));
    assert.deepEqual(commands, ["git status", "report"]);
    assert.equal(timeout.isError, true);
    assert.doesNotMatch(JSON.stringify([full, timeout]), /pi-bash-|Full output:/);
    const [okText, errorText] = [full, timeout].map(({ content }) => {
      assert.equal(content[0].type, "text");
      return content[0].text;
    });
    assert.match(okText, /^\[SSH preview · read /);
    assert.match(errorText, /SSH excerpt · read /);
    assert.match(errorText, /timed out after 1 seconds/);
    const renderers = session.extensionRunner.resolveToolRenderers("bash", () => session.getToolDefinition("bash"));
    const row = new ToolExecutionComponent("bash", "id", { command: "report" }, {}, renderers, { requestRender() {} } as TUI, dir);
    row.updateResult({ ...timeout, durationMs: 1500 });
    for (const expanded of [false, true, false]) {
      row.setExpanded(expanded);
      for (const width of [34, 80, 140]) {
        const rows = row.render(width);
        assert.ok(rows.every(line => visibleWidth(line) <= width));
        const text = rows.map(line => stripVTControlCharacters(line).trim()).join(" ");
        assert.match(text, /timed out/);
        assert.match(text, /Took 1.5s/);
        assert.equal(text.replaceAll(" ", "").includes(logRef(errorText)), expanded);
        assert.doesNotMatch(text, /Full output:|Truncated:|pi-bash-/);
      }
    }
    assert.deepEqual(timeout.content, [{ type: "text", text: errorText }]);
    const [long, tail] = await run(
      fauxToolCall("read", { path: logRef(okText), limit: 1 }),
      fauxToolCall("read", { path: logRef(errorText), offset: 509 }),
    );
    assert.equal(long.content[0].type, "text");
    assert.ok(Buffer.byteLength(long.content[0].text) <= DEFAULT_MAX_BYTES);
    assert.match(long.content[0].text, /prefix only/);
    assert.doesNotMatch(long.content[0].text, /\ufffd/);
    assert.match(JSON.stringify(tail.content), /Command timed out/);
    assert.doesNotMatch(JSON.stringify(tail.content), /pi-bash-/);
  });
}

test("compound shell grouping runs on adjacent final text only", () => {
  const cmd="cd src && rg -n 'a|b' . | head -20";
  const input="a.ts:1:a\na.ts:2:b\nother text\na.ts:12:c\nM a.ts\n";
  assert.equal(plan(cmd,"group"),undefined);
  assert.equal(searchOutput(cmd,input),"a.ts:\n1:a\n2:b\nother text\na.ts:12:c\nM a.ts\n");
  assert.equal(searchOutput("rg a | wc -l","9\n"),"9\n");
  for (const other of [
    "rg -n --json a", "rg -n --column x", "rg -n --replace text x", "rg -n --vimgrep x", "rg -0n x",
    "echo 'foo; rg -n title'", "printf data | grep -n foo", "rg -n x | cat unrelated", `${cmd}; git status`,
  ]) {
    assert.equal(searchOutput(other,input),input);
  }
  const windows="C:\\src\\a.rs:5:x\nC:\\src\\a.rs:6:y";
  assert.equal(searchOutput("rg -n x",windows),"C:\\src\\a.rs:\n5:x\n6:y");
});

test("SSH references are bounded, reject paths and never disclose local log locations", async () => {
  const store = new RemoteLogs(12);
  const a=store.store("left\nright")!;
  assert.equal(store.read({path:a,offset:2,limit:1}),"right");
  assert.equal(store.read({path:a,offset:0}),undefined);
  assert.equal(store.read({path:"../src/a.ts"}),undefined);
  store.store("next");
  assert.equal(store.read({path:a}),undefined);
  assert.equal(store.store("a".repeat(16)),undefined);
  const remote=new RemoteLogs();
  const source="data\n".repeat(800);
  const output=await new SessionLogs().format({
    isError:false,details:{fullOutputPath:"/local/workspace/out.log",truncation:{truncated:true} as any}
  },source+"\n\n[Showing lines 1-800. Full output: /local/workspace/out.log]",1024,{command:"git log",remote});
  assert.doesNotMatch(output.text,/\/local\/workspace/);
  assert.equal(remote.read({ path: logRef(output.text) }), source);
});

test("SSH log ranges use Pi's own line and byte limits, not a preview budget", () => {
  const logs = new RemoteLogs();
  const lines = Array.from({ length: 1000 }, (_, i) => `row ${i + 1}`.padEnd(499, "x"));
  const path = logs.store(lines.join("\n"))!;
  const partial = logs.read({ path, offset: 9, limit: 992 })!;
  const [body, notice] = partial.split("\n\n");
  assert.ok(Buffer.byteLength(partial) <= DEFAULT_MAX_BYTES);
  const nearBoundary = logs.store(("x".repeat(99) + "\n").repeat(1000))!;
  const bounded = logs.read({ path: nearBoundary })!;
  assert.ok(Buffer.byteLength(bounded) <= DEFAULT_MAX_BYTES);
  assert.match(bounded, /offset=512/);
  assert.equal(body, lines.slice(8, 110).join("\n"));
  assert.match(notice, /offset=111/);
  assert.equal(logs.read({ path, offset: 901 }), lines.slice(900).join("\n"));
  const many = logs.store("x\n".repeat(2500))!;
  assert.match(logs.read({ path: many, limit: 2500 })!, new RegExp(`offset=${DEFAULT_MAX_LINES + 1}`));
  const single = logs.store("汉字🚀".repeat(65536) + "\nlast")!;
  const prefix = logs.read({ path: single, limit: 1 })!;
  assert.ok(Buffer.byteLength(prefix) <= DEFAULT_MAX_BYTES);
  assert.match(prefix, /prefix only.*offset=2/s);
  assert.equal(logs.read({ path: single, offset: 2 }), "last");
  assert.doesNotMatch(prefix, /\ufffd/);
});

test("SSH timeout tails without Pi details keep their status but not local paths", async () => {
  const remote = new RemoteLogs();
  const logs = new SessionLogs();
  const aborted = await logs.format({ isError: true }, "hit\n".repeat(1500) +
    "\n\n[Showing lines 501-2000 of 2000. Full output: /local/workspace/out.log]\n\nCommand aborted",
    1024, { command: "rg --heading -n hit", remote });
  assert.match(aborted.text, /Command aborted/);
  assert.doesNotMatch(aborted.text, /\/local\/workspace/);
  for (const tail of ["short", "测试".repeat(10000)]) {
    for (const marker of ["lines 1089-1600 of 1600 (50.0KB limit)", "last 50.0KB of line 1 (line is 640.0KB)"]) {
      const status = "\n\nCommand timed out after 1 seconds";
      const text = `${tail}\n\n[Showing ${marker}. Full output: /local/workspace/output.log]${status}`;
      const view = await logs.format({ isError: true }, text, 4096, { remote });
      assert.match(view.text, /SSH excerpt/);
      assert.match(view.text, /timed out/);
      assert.doesNotMatch(view.text, /\/local\/workspace/);
      const recovered = remote.read({ path: logRef(view.text) })!;
      assert.doesNotMatch(recovered, /\/local\/workspace/);
      if (tail === "short") assert.equal(recovered, tail + status);
    }
  }
});
