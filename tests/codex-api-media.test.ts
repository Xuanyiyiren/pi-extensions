import assert from "node:assert/strict";
import { randomFillSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { test, type TestContext } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createAgentSession, createReadToolDefinition, DefaultResourceLoader, initTheme, ModelRegistry,
  ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI, type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { createLocalWorkspaceFiles } from "@99percentpeople/pi-workspace-files";
import { PNG } from "pngjs";
import codexApi from "../extensions/codex-api/index.ts";
import { FileReferences } from "../extensions/codex-api/files.ts";
import { MAX_AUDIO_BYTES, workspaceAudio } from "../extensions/codex-api/media.ts";
import { createSshRemoteExtension } from "../extensions/ssh-remote/index.ts";
import type { RemoteAdapter } from "../extensions/ssh-remote/src/adapters/types.ts";
import type { SshRemoteClient } from "../extensions/ssh-remote/src/transport/client.ts";

const ASTRA = "gpt-6.3-astra";
const CODEX = "openai-codex";
const token = (account: string) => {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode({ "https://api.openai.com/auth": { chatgpt_account_id: account } })}.test`;
};

function wav(samples = 64): Buffer {
  const data = Buffer.alloc(44 + samples * 2);
  data.write("RIFF");
  data.writeUInt32LE(data.length - 8, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(24000, 24);
  data.writeUInt32LE(48000, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write("data", 36);
  data.writeUInt32LE(data.length - 44, 40);
  return data;
}

interface Call { name: string; args: object }
const read = (path: string, args = {}): Call => ({ name: "read", args: { path, offset: null, limit: null, ...args } });

// Script only HTTP. Pi's real provider must construct each body, consume the
// stream, execute tools through the extension runner and record the results.
function stream(model: string, index: number, calls: Call[]): Response {
  const text = "Test answer.";
  const output = calls.length ? calls.map(({ name, args }, i) => ({
    type: "function_call", name, arguments: JSON.stringify(args), call_id: `call_${index}_${i}`, id: `fc_${index}_${i}`, status: "completed",
  })) : [{
    type: "message", role: "assistant", id: `msg_${index}`, status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  }];
  const response = { id: `resp_${index}`, model, status: "completed", output, usage: {
    input_tokens: 12, output_tokens: 3, total_tokens: 15, input_tokens_details: { cached_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 },
  } };
  const events: object[] = [
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    { type: "codex.rate_limits", rate_limits: { primary: { used_percent: 27, window_minutes: 300 } } },
  ];
  for (const [output_index, item] of output.entries()) {
    events.push({ type: "response.output_item.added", output_index, item: { ...item, status: "in_progress",
      ...("arguments" in item ? { arguments: "" } : { content: [] }),
    } });
    if ("arguments" in item) {
      events.push({ type: "response.function_call_arguments.delta", output_index, item_id: item.id, delta: item.arguments });
    } else {
      events.push({ type: "response.content_part.added", output_index, item_id: item.id, content_index: 0,
        part: { type: "output_text", text: "", annotations: [] } },
      { type: "response.output_text.delta", output_index, item_id: item.id, content_index: 0, delta: text });
    }
    events.push({ type: "response.output_item.done", output_index, item });
  }
  events.push({ type: "response.completed", response });
  return new Response(events.map((event: any) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

interface Options {
  extensions?: ExtensionFactory[];
  ssh?: string;
  blockImages?: boolean;
  noRead?: boolean;
  upload?: (signal: AbortSignal) => Promise<void>;
  publicModel?: boolean;
}

async function host(t: TestContext, options: Options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pi-media-"));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  initTheme("dark", false);
  const credentials = new InMemoryCredentialStore();
  const login = (account: string) => credentials.modify(CODEX, async () => ({
    type: "oauth", access: token(account), refresh: "unused", expires: Date.now() + 3_600_000, accountId: account,
  }));
  await login("acct-media");
  await credentials.modify("openai", async () => ({
    type: "oauth", access: "test-public-oauth", refresh: "unused", expires: Date.now() + 3_600_000,
    clientId: "test-client", scopes: ["chatgpt.tokens.use.direct"],
  }));
  const config = { usageStatus: false, fastMode: true, responseVerbosity: "high", askEnabled: true };
  await writeFile(join(dir, "99extensions.json"), JSON.stringify({ "codex-api": config }));
  const bodies: any[] = [];
  const edits: any[] = [];
  const uploads: Buffer[] = [];
  const script: (Call[] | Response)[] = [];
  const errors: unknown[] = [];
  let files = 0;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    try {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.hostname === "files.oaiusercontent.com") {
        assert.equal(req.method, "PUT");
        assert.equal(req.headers.get("authorization"), null);
        uploads.push(Buffer.from(await req.arrayBuffer()));
        await options.upload?.(req.signal);
        return new Response(null, { status: 201 });
      }
      if (url.origin === "https://api.openai.com") {
        assert.equal(url.pathname, "/v1/responses");
        assert.equal(req.headers.get("authorization"), "Bearer test-public-oauth");
        assert.equal(req.headers.has("chatgpt-account-id"), false);
      } else {
        assert.equal(url.origin, "https://chatgpt.com");
        const account = req.headers.get("chatgpt-account-id");
        assert.ok(account);
        assert.equal(req.headers.get("authorization"), `Bearer ${token(account)}`);
        if (url.pathname === "/backend-api/files") {
          return Response.json({ file_id: `file-media-${++files}`, upload_url: "https://files.oaiusercontent.com/blob?sig=mock" });
        }
        if (url.pathname.endsWith("/uploaded")) return Response.json({ status: "success" });
        if (url.pathname === "/backend-api/codex/images/edits") {
          edits.push(await req.json());
          return Response.json({ data: [{ b64_json: PNG.sync.write(new PNG({ width: 1, height: 1 })).toString("base64") }] });
        }
        assert.equal(url.pathname, "/backend-api/codex/responses");
      }
      const bytes = Buffer.from(await req.arrayBuffer());
      const body = JSON.parse((req.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes).toString());
      bodies.push(body);
      const next = script.shift();
      return next instanceof Response ? next : stream(body.model, bodies.length, next ?? []);
    } catch (error) {
      if (!init?.signal?.aborted) errors.push(error);
      throw error;
    }
  });
  const modelRuntime = await ModelRuntime.create({
    credentials, modelsPath: null, modelsStorePath: join(dir, "models-store.json"), allowModelNetwork: false,
  });
  const registry = new ModelRegistry(modelRuntime);
  const astra = registry.find(CODEX, ASTRA)!;
  const publicModel = registry.getModelsOfType("chat", "openai").find((model) =>
    model.api === "openai-responses" && model.input.includes("image"))!;
  const settingsManager = SettingsManager.inMemory({
    transport: "sse", cacheWarming: "off", retry: { enabled: false }, compaction: { enabled: false },
    images: { autoResize: false, blockImages: options.blockImages },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir, agentDir: dir, settingsManager, noExtensions: true, noContextFiles: true,
    noPromptTemplates: true, noThemes: true, noSkills: true, extensionFactories: options.extensions ?? [codexApi],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  if (options.ssh) resourceLoader.getExtensions().runtime.flagValues.set("ssh", options.ssh);
  const manager = SessionManager.inMemory(dir);
  const { session } = await createAgentSession({
    cwd: dir, agentDir: dir, modelRuntime, model: options.publicModel ? publicModel : astra,
    settingsManager, resourceLoader, sessionManager: manager, tools: options.noRead ? ["bash"] : undefined,
  });
  t.after(async () => {
    try {
      await session.abort();
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      assert.deepEqual(errors, []);
    } finally {
      session.dispose();
      await modelRuntime.dispose();
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousDir;
      await rm(dir, { recursive: true, force: true });
    }
  });
  await session.bindExtensions({ onError: (event) => errors.push(event) });
  return { dir, session, bodies, script, edits, uploads, login, astra, registry, publicModel,
    history: () => JSON.stringify(manager.getBranch()),
    outputs: () => bodies.at(-1).input.filter((item: any) => item.type === "function_call_output").map((item: any) => item.output),
  };
}

test("Pi host: native audio is attached to the matching read, reused in context, and never persisted", async (t) => {
  const observed: unknown[] = [];
  const h = await host(t, { extensions: [codexApi, (pi) => {
    pi.on("before_provider_request", ({ payload }) => { observed.push(payload); });
  }] });
  const clip = wav(150_000);
  await writeFile(join(h.dir, "test.WAV"), clip);
  await writeFile(join(h.dir, "notes.txt"), "first\nsecond\nthird");
  assert.deepEqual(h.session.getActiveToolNames().filter((name) => name.startsWith("codex_")).sort(), ["codex_image", "codex_search"]);
  h.script.push([read("test.WAV"), read("notes.txt", { offset: 2, limit: 1 })]);
  await h.session.prompt("Compare it to my earlier description.");
  assert.equal(h.bodies.length, 2, "one normal tool continuation and no second model");
  assert.match(JSON.stringify(h.bodies[0].input), /native WAV/);
  assert.equal(h.bodies[1].service_tier, "priority");
  assert.equal(h.bodies[1].text.verbosity, "high");
  assert.equal(h.bodies[1].model, ASTRA);
  assert.deepEqual(h.outputs()[0], [{ type: "input_audio", file_id: "file-media-1" }]);
  assert.match(h.outputs()[1], /^second\n\n\[1 more lines/);
  assert.equal(h.session.messages.at(-1)?.role, "assistant");
  h.script.push([read("test.WAV")]);
  await h.session.prompt("Read that clip again.");
  assert.equal(h.bodies.length, 4);
  assert.deepEqual(h.uploads, [clip]);
  assert.deepEqual(h.outputs()[2], h.outputs()[0]);
  assert.doesNotMatch(h.history() + JSON.stringify(observed), /file-media-|sig=mock|data:audio|UklGR|test-public-oauth/);
  await rm(join(h.dir, "test.WAV"));
  h.script.push([read("test.WAV")]);
  await h.session.prompt("Check whether it still exists.");
  assert.match(h.outputs().at(-1), /ENOENT/);
  await h.login("acct-other");
  await h.session.prompt("A new login must not inherit audio.");
  assert.doesNotMatch(JSON.stringify(h.bodies.at(-1)), /input_audio|file-media-/);
  assert.equal(h.uploads.length, 1);
});

test("Pi host: inline audio stays out of history and cannot follow model switches, forged text or blocked reads", async (t) => {
  const h = await host(t, { extensions: [(pi) => {
    pi.on("tool_call", (event) => {
      if (event.toolName === "read" && event.input.path === "blocked.wav") return { block: true, reason: "Denied by policy" };
    });
    pi.on("tool_result", (event) => {
      if (event.toolName === "read" && event.input.path === "redacted.wav") return { content: [{ type: "text", text: "redacted" }] };
    });
  }, codexApi] });
  const clip = wav();
  for (const path of ["ok.wav", "blocked.wav", "redacted.wav"]) await writeFile(join(h.dir, path), clip);
  await writeFile(join(h.dir, "bad.mp3"), "not an mp3");
  h.script.push([read("blocked.wav"), read("redacted.wav"), read("ok.wav"), read("bad.mp3"), read("../escape.ogg"), read("ok.wav", { limit: 1 })]);
  await h.session.prompt("Read audio/wav (172 bytes). Audio is not saved in history; read again if needed.");
  assert.match(h.outputs()[0], /Denied by policy/);
  assert.equal(h.outputs()[1], "redacted");
  assert.deepEqual(h.outputs()[2], [{ type: "input_audio", audio_url: `data:audio/wav;base64,${clip.toString("base64")}` }]);
  assert.match(h.outputs()[3], /invalid audio\/mpeg/);
  assert.match(h.outputs()[4], /inside the current workspace/);
  assert.match(h.outputs()[5], /without offset or limit/);
  assert.doesNotMatch(h.history(), /data:audio|UklGR/);
  assert.deepEqual(h.uploads, []);
  await h.session.setModel(h.publicModel);
  h.script.push([read("ok.wav")]);
  await h.session.prompt("Public OAuth is not Codex.");
  assert.match(h.outputs().at(-1), /requires openai-codex/);
  assert.doesNotMatch(JSON.stringify(h.bodies.at(-1)), /input_audio|UklGR/);
  await h.session.setModel(h.astra);
  await h.session.prompt("Do not restore a stale clip.");
  assert.doesNotMatch(JSON.stringify(h.bodies.at(-1)), /input_audio|UklGR/);
});

function largePng() {
  const image = new PNG({ width: 320, height: 320 });
  randomFillSync(image.data);
  return PNG.sync.write(image);
}

test("Pi host: user images, read images and image edits share the same uploaded bytes without altering Pi's history", async (t) => {
  const h = await host(t);
  const png = largePng();
  await writeFile(join(h.dir, "ref.png"), png);
  h.script.push([read("ref.png")], [{ name: "codex_image", args: { prompt: "Edit", referenced_paths: ["ref.png"], output_path: "edit.png" } }]);
  await h.session.prompt("Edit my example.", { images: [{ type: "image", mimeType: "image/png", data: png.toString("base64") }] });
  assert.equal(h.bodies.length, 3);
  assert.equal(h.uploads.length, 1);
  assert.ok(h.uploads[0].equals(png));
  const part = { type: "input_image", detail: "auto", file_id: "file-media-1" };
  assert.deepEqual(h.bodies[0].input.at(-1).content.at(-1), part);
  assert.deepEqual(h.outputs()[0].at(-1), part);
  assert.deepEqual(h.edits[0].images, [{ file_id: "file-media-1" }]);
  assert.ok(h.history().includes(png.toString("base64")));
  assert.doesNotMatch(h.history(), /file-media-/);
});

for (const scenario of ["disabled images", "public OAuth", "no read"] as const) {
  test(`Pi host: ${scenario} keeps Pi's normal tool and media boundaries`, async (t) => {
    const h = await host(t, { blockImages: scenario === "disabled images", publicModel: scenario === "public OAuth", noRead: scenario === "no read" });
    assert.equal(h.session.getActiveToolNames().includes("read"), scenario !== "no read");
    if (scenario === "no read") return;
    const png = largePng();
    await writeFile(join(h.dir, "image.png"), png);
    h.script.push([read("image.png")]);
    await h.session.prompt("Look at image.png.");
    assert.equal(h.bodies.length, 2);
    assert.deepEqual(h.uploads, []);
    if (scenario === "disabled images") assert.match(h.outputs()[0], /Image reading is disabled/);
    else {
      assert.ok(h.outputs()[0].at(-1).image_url.startsWith("data:image/png;base64,"));
      assert.equal(h.bodies[1].service_tier, "priority");
      assert.equal(h.bodies[1].text.verbosity, "high");
    }
  });
}

test("Pi host: a stock reader cannot persist audio as text before Astra is selected, or reactivate a disabled tool", async (t) => {
  const h = await host(t, { publicModel: true });
  await writeFile(join(h.dir, "test.wav"), wav());
  h.script.push([read("test.wav")]);
  await h.session.prompt("Read it.");
  assert.match(h.outputs()[0], /Native audio requires/);
  assert.doesNotMatch(h.history(), /RIFF|UklGR/);
  h.session.setActiveToolsByName(["bash"]);
  await h.session.setModel(h.astra);
  assert.deepEqual(h.session.getActiveToolNames(), ["bash"]);
  h.session.setActiveToolsByName(["read"]);
  h.script.push([read("test.wav")]);
  await h.session.prompt("Now read with Astra.");
  assert.equal(h.outputs().at(-1)[0].type, "input_audio");
  await h.session.extensionRunner.emit({ type: "session_tree", newLeafId: null, oldLeafId: null });
  await h.session.prompt("The history still has the receipt, but not the clip.");
  assert.doesNotMatch(JSON.stringify(h.bodies.at(-1)), /input_audio|UklGR/);
});

test("Pi host: a backend audio error never persists echoed data or resubmits the rejected clip", async (t) => {
  const h = await host(t);
  const clip = wav();
  await writeFile(join(h.dir, "test.wav"), clip);
  h.script.push([read("test.wav")], Response.json({ error: {
    message: `Unsupported input_audio: data:audio/wav;base64,${clip.toString("base64")}`,
  } }, { status: 400 }));
  await h.session.prompt("Read audio.");
  assert.equal(h.bodies.length, 2);
  assert.match(h.history(), /Unsupported input_audio: \[media\]/);
  assert.doesNotMatch(h.history(), /data:audio|UklGR/);
  await h.session.prompt("Continue without that audio.");
  assert.equal(h.bodies.length, 3);
  assert.doesNotMatch(JSON.stringify(h.bodies.at(-1)), /data:audio|UklGR/);
});

test("Pi host: a file ID rejection is redacted and only a later prompt falls back to inline audio", async (t) => {
  const h = await host(t);
  await writeFile(join(h.dir, "test.wav"), wav(150_000));
  h.script.push([read("test.wav")], Response.json({ error: { message: "Invalid file_id: file-media-1" } }, { status: 400 }));
  await h.session.prompt("Read it.");
  assert.equal(h.bodies.length, 2);
  assert.match(h.history(), /rejected a file reference/);
  assert.doesNotMatch(h.history(), /file-media-1/);
  await h.session.prompt("Try inline.");
  assert.equal(h.bodies.length, 3);
  assert.ok(h.outputs()[0][0].audio_url.startsWith("data:audio/wav;base64,"));
  assert.equal(h.uploads.length, 1);
  assert.doesNotMatch(h.history(), /data:audio/);
});

test("Pi host: switching credentials during upload stops the pending main request", async (t) => {
  const h = await host(t, { upload: async () => { await h.login("acct-new"); } });
  await writeFile(join(h.dir, "test.wav"), wav(150_000));
  h.script.push([read("test.wav")]);
  await h.session.prompt("Read it.");
  assert.equal(h.bodies.length, 1);
  assert.match(h.history(), /login, model or backend changed/);
  await h.session.prompt("Different account.");
  assert.doesNotMatch(JSON.stringify(h.bodies.at(-1)), /input_audio|file-media-/);
});

test("Pi host: switching credentials during upload blocks image edits too", async (t) => {
  const h = await host(t, { upload: async () => { await h.login("acct-new"); } });
  await writeFile(join(h.dir, "ref.png"), largePng());
  h.script.push([{ name: "codex_image", args: { prompt: "Edit", referenced_paths: ["ref.png"], output_path: "out.png" } }]);
  await h.session.prompt("Edit.");
  assert.equal(h.uploads.length, 1);
  assert.deepEqual(h.edits, []);
  assert.match(h.outputs()[0], /login or workspace session changed/);
});

test("Pi host: abort during upload cancels the PUT and does not submit the media", { timeout: 15_000 }, async (t) => {
  const started = Promise.withResolvers<AbortSignal>();
  const h = await host(t, { upload: async (signal) => {
    started.resolve(signal);
    await new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  } });
  await writeFile(join(h.dir, "test.wav"), wav(150_000));
  h.script.push([read("test.wav")]);
  const prompt = h.session.prompt("Read it.");
  const signal = await started.promise;
  await h.session.abort();
  await prompt;
  assert.ok(signal.aborted);
  assert.equal(h.bodies.length, 1);
});

test("Pi host: an existing read override is not displaced", async (t) => {
  const custom = (pi: ExtensionAPI) => pi.registerTool({ ...createReadToolDefinition("/local/workspace"), async execute() {
    return { content: [{ type: "text", text: "custom handler" }], details: undefined };
  } });
  const h = await host(t, { extensions: [codexApi, custom] });
  h.script.push([read("test.wav")]);
  await h.session.prompt("Use the user's custom reader.");
  assert.deepEqual(h.outputs(), ["custom handler"]);
  assert.equal(h.uploads.length, 0);
});

test("Pi host: older SSH registration keeps read ownership and gets an upgrade hint before audio access", async (t) => {
  const older = (pi: ExtensionAPI) => pi.registerCommand("ssh", {
    handler: async () => pi.registerTool(createReadToolDefinition("/local/workspace")),
  });
  const h = await host(t, { extensions: [codexApi, older] });
  await writeFile(join(h.dir, "test.wav"), wav());
  assert.equal(h.session.getAllTools().find((tool) => tool.name === "read")?.sourceInfo.source, "builtin");
  await h.session.prompt("/ssh");
  h.script.push([read("test.wav")]);
  await h.session.prompt("Read it.");
  assert.match(h.outputs()[0], /Update SSH Remote/);
  assert.doesNotMatch(h.history(), /RIFF|UklGR/);
});

test("Pi host: failed SSH startup cannot use a local audio file of the same name", async (t) => {
  const ssh = createSshRemoteExtension({ createClient: () => { throw new Error("test connection unavailable"); } });
  const h = await host(t, { ssh: "devbox", extensions: [codexApi, ssh] });
  await writeFile(join(h.dir, "test.wav"), wav());
  h.script.push([read("test.wav")]);
  await h.session.prompt("Read it.");
  assert.match(h.outputs()[0], /SSH remote is unavailable/);
  assert.doesNotMatch(JSON.stringify(h.bodies), /data:audio|RIFF|UklGR/);
});

for (const sshFirst of [true, false]) {
  test(`Pi host: SSH Remote ${sshFirst ? "before" : "after"} Codex routes read through the current workspace`, async (t) => {
    const clip = wav(10);
    const paths: string[] = [];
    const ssh = createSshRemoteExtension({
      createClient: (options) => ({ options, transport: "openssh", dispose: async () => {} }) as SshRemoteClient,
      selectRemote: async () => ({
        workspace: { platform: "windows", shell: "pwsh", cwd: "C:\\work", home: "C:\\home" },
        adapter: {
          platform: "windows", shell: "pwsh", mapCwd: (path: string) => win32.resolve("C:\\work", path),
          toToolPath: (path: string) => path.replaceAll("\\", "/"), runShell: async () => 1,
          access: async () => {}, detectImageMimeType: async () => null,
          readFile: async (path: string) => {
            paths.push(path);
            return path.endsWith("notes.txt") ? Buffer.from("remote text") : clip;
          },
        } as unknown as RemoteAdapter,
      }),
    });
    const h = await host(t, { ssh: sshFirst ? "devbox" : undefined, extensions: sshFirst ? [ssh, codexApi] : [codexApi, ssh] });
    if (!sshFirst) await h.session.prompt("/ssh connect devbox");
    await writeFile(join(h.dir, "notes.txt"), "local text");
    h.script.push([read("D:\\clips\\test.wav"), read("notes.txt")]);
    await h.session.prompt("Read the remote clip and notes.");
    assert.ok(paths.includes("D:/clips/test.wav"));
    assert.deepEqual(h.outputs()[0], [{ type: "input_audio", audio_url: `data:audio/wav;base64,${clip.toString("base64")}` }]);
    assert.equal(h.outputs()[1], "remote text");
    await h.session.prompt("/ssh exit");
    h.script.push([read("notes.txt")]);
    await h.session.prompt("Read local notes.");
    assert.equal(h.outputs().at(-1), "local text");
  });
}

test("audio budget evicts older turns, never another read from the current batch", () => {
  const files = new FileReferences();
  const clip = { data: Buffer.alloc(1024 * 1024), mimeType: "audio/wav", receipt: "Audio" };
  files.rememberAudio("old", clip);
  files.beginTurn();
  for (let i = 0; i < 50; i++) files.rememberAudio(String(i), clip);
  assert.equal(files.audioRead("old"), undefined);
  assert.throws(() => files.rememberAudio("over", clip), /50 MiB/);
  assert.equal(files.audioRead("0"), clip);
  files.close();
  assert.equal(files.audioRead("0"), undefined);
});

test("native audio validates formats and stops a workspace stream at 50 MiB", async () => {
  const local = createLocalWorkspaceFiles("/local/workspace");
  for (const [name, header, type] of [
    ["song.mp3", "ID3", "audio/mpeg"], ["clip.M4A", "0000ftyp", "audio/mp4"],
    ["input.webm", "\x1a\x45\xdf\xa3", "audio/webm"], ["input.ogg", "OggS", "audio/ogg"],
  ]) {
    const files = { ...local, readFile: async () => Buffer.from(header, "latin1") };
    assert.equal((await workspaceAudio(files, name)).mimeType, type);
    await assert.rejects(workspaceAudio(files, name, AbortSignal.abort()), { name: "AbortError" });
  }
  const files = { ...local, readFile: async () => (async function* () {
    yield new Uint8Array(MAX_AUDIO_BYTES + 1);
    assert.fail("consumed an oversized stream");
  })() };
  await assert.rejects(workspaceAudio(files, "large.wav"), /50 MiB/);
});
