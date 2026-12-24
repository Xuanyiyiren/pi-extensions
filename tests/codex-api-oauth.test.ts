import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Model, Api } from "@earendil-works/pi-ai";
import { VERSION, type ExtensionAPI, type ExtensionContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  CodexApiClient,
  CodexOAuthError,
  createCodexApiClient,
  DEFAULT_CODEX_API_CONFIG,
  registerCodexImageTool,
  registerCodexSearchTool,
  registerCodexUsageAndFast,
} from "../extensions/codex-api/index.ts";

function subscriptionModel(provider: "openai" | "openai-codex" = "openai", id = "gpt-test"): Model<Api> {
  return {
    id,
    name: id,
    provider,
    api: provider === "openai" ? "openai-responses" : "openai-codex-responses",
    baseUrl: provider === "openai" ? "https://api.openai.com/v1" : "https://chatgpt.com/backend-api",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 128000,
    maxTokens: 8192,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

function legacyToken(): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode({
    "https://api.openai.com/auth": { chatgpt_account_id: "acct-legacy-test" },
  })}.test-signature`;
}

function fixture(options: {
  active?: Model<Api>;
  models?: Model<Api>[];
  oauthProviders?: string[];
} = {}): any {
  const active = options.active ?? subscriptionModel();
  const models = options.models ?? [active];
  const oauth = new Set(options.oauthProviders ?? ["openai", "openai-codex"]);
  return {
    cwd: "/local/workspace",
    model: active,
    modelRegistry: {
      getModelsOfType: (type: string, provider?: string) => {
        assert.equal(type, "chat");
        return models.filter((model) => !provider || model.provider === provider);
      },
      isUsingOAuth: (model: Model<Api>) => oauth.has(model.provider),
      getApiKeyAndHeaders: async (model: Model<Api>) => ({
        ok: true,
        apiKey: model.provider === "openai-codex" ? legacyToken() : "test-openai-oauth-access",
      }),
      complete: async () => { throw new Error("Unexpected completion"); },
    },
    sessionManager: { getSessionId: () => "test-session", buildContextEntries: () => [] },
  };
}

function captureTool(register: (pi: ExtensionAPI) => void): ToolDefinition {
  let tool: ToolDefinition | undefined;
  register({
    registerTool: (value: ToolDefinition) => { tool = value; },
    on: () => {},
    events: new EventEmitter(),
  } as unknown as ExtensionAPI);
  assert.ok(tool);
  return tool;
}

test("Codex backend clients use only openai-codex credentials under an active openai OAuth model", async () => {
  const native = subscriptionModel();
  const legacy = subscriptionModel("openai-codex");
  const ctx = fixture({ active: native, models: [native, legacy] });
  const resolvedProviders: string[] = [];
  ctx.modelRegistry.getApiKeyAndHeaders = async (model: Model<Api>) => {
    resolvedProviders.push(model.provider);
    assert.equal(model.provider, "openai-codex");
    return { ok: true, apiKey: legacyToken(), baseUrl: "https://chatgpt.com/backend-api/codex/responses" };
  };
  const client = await createCodexApiClient(ctx, { fetch: async (input, init) => {
    const request = new Request(input, init);
    assert.equal(request.url, "https://chatgpt.com/backend-api/wham/usage");
    assert.equal(request.headers.get("authorization"), `Bearer ${legacyToken()}`);
    assert.equal(request.headers.get("chatgpt-account-id"), "acct-legacy-test");
    return Response.json({ rate_limit: {} });
  } });
  assert.equal(client.rootUrl, "https://chatgpt.com/backend-api/codex");
  await client.get("../wham/usage");
  assert.deepEqual(resolvedProviders, ["openai-codex"]);

  ctx.modelRegistry.getModelsOfType = () => [native];
  await assert.rejects(() => createCodexApiClient(ctx), (error: unknown) => {
    assert.ok(error instanceof CodexOAuthError);
    assert.match(error.message, /\/login openai-codex \(OpenAI Codex\).*separate Codex login.*\/login openai does not authorize/);
    return true;
  });
  assert.deepEqual(resolvedProviders, ["openai-codex"], "never resolve the newer OpenAI token for a legacy endpoint");
});

test("a stale OAuth snapshot cannot authorize an API key or survive logout during resolution", async () => {
  const ctx = fixture({ active: subscriptionModel("openai-codex") });
  ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: true, apiKey: "sk-test-not-a-real-key" });
  await assert.rejects(createCodexApiClient(ctx), /current OAuth login/);
  ctx.modelRegistry.getApiKeyAndHeaders = async () => {
    ctx.modelRegistry.isUsingOAuth = () => false;
    return { ok: true, apiKey: legacyToken() };
  };
  await assert.rejects(createCodexApiClient(ctx), /current OAuth login/);
});

test("all authorized providers call search directly without switching models or delegating", async (t) => {
  const active = subscriptionModel("openai", "future-model");
  const first = subscriptionModel("openai-codex", "gpt-5.6-luna");
  const matching = subscriptionModel("openai-codex", active.id);
  const known = subscriptionModel("openai-codex", "gpt-6.3-astra");
  const ctx = fixture({ active, models: [active, first, matching, known] });
  const completion = t.mock.method(ctx.modelRegistry, "complete");
  const models: string[] = [];
  const tool = captureTool((pi) => registerCodexSearchTool(pi, () => DEFAULT_CODEX_API_CONFIG));
  const network = t.mock.method(globalThis, "fetch", async (url, init) => {
    const request = new Request(url, init);
    assert.equal(request.url, "https://chatgpt.com/backend-api/codex/alpha/search");
    assert.equal(request.headers.get("authorization"), `Bearer ${legacyToken()}`);
    assert.equal(request.headers.get("originator"), "pi");
    assert.equal(request.headers.get("version"), VERSION);
    const body = await request.json();
    assert.deepEqual(body.settings.allowed_callers, ["direct"]);
    assert.equal(body.input, undefined, "do not forward the conversation");
    models.push(body.model);
    return Response.json({ output: "Paper found" });
  });
  const args = { literature_search_query: [{ q: "Sample query" }] };
  const web = { search_query: args.literature_search_query };
  assert.equal(tool.parameters.properties?.model, undefined);
  assert.equal(tool.parameters.properties?.search_model, undefined);
  await tool.execute("paper", args, undefined, undefined, ctx);
  await tool.execute("web", web, undefined, undefined, ctx);
  ctx.model = subscriptionModel("openai", "no-codex-counterpart");
  await tool.execute("unmatched", args, undefined, undefined, ctx);
  ctx.model = known;
  await tool.execute("codex", args, undefined, undefined, ctx);
  assert.equal(ctx.model, known);
  ctx.model = { ...active, provider: "anthropic", api: "anthropic-messages" };
  await assert.rejects(tool.execute("blocked", args, undefined, undefined, ctx), /Other providers/);
  const crossProvider = captureTool((pi) => registerCodexSearchTool(pi, () => ({
    ...DEFAULT_CODEX_API_CONFIG, allowOtherProviders: true,
  })));
  await crossProvider.execute("third-party", args, undefined, undefined, ctx);
  await crossProvider.execute("third-party-web", web, undefined, undefined, ctx);
  assert.deepEqual(models, Array(6).fill("gpt-6.2-sol"), "independent of catalog order, matching ID and caller");
  assert.equal(ctx.model.provider, "anthropic");
  assert.equal(completion.mock.callCount(), 0);
  ctx.model = active;
  ctx.modelRegistry.isUsingOAuth = (model: Model<Api>) => model.provider === "openai";
  await assert.rejects(tool.execute("expired", args, undefined, undefined, ctx), /separate Codex login/);
  assert.equal(network.mock.callCount(), 6);
});

test("search and images report missing legacy OAuth before making any backend request", async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "pi-codex-oauth-tools-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const requests = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected network request"); });
  const ctx = fixture({ oauthProviders: ["openai"] });
  ctx.cwd = temporary;
  const search = captureTool((pi) => registerCodexSearchTool(pi, () => DEFAULT_CODEX_API_CONFIG));
  const image = captureTool((pi) => registerCodexImageTool(pi, () => DEFAULT_CODEX_API_CONFIG));
  await assert.rejects(
    () => search.execute("search-test", { search_query: [{ q: "test query" }] }, undefined, undefined, ctx),
    /separate Codex login/,
  );
  await assert.rejects(
    () => image.execute("image-test", { prompt: "test", output_path: join(temporary, "unused.png") }, undefined, undefined, ctx),
    /separate Codex login/,
  );
  assert.equal(requests.mock.callCount(), 0);
});

test("nullable provider headers delete defaults case-insensitively while retaining mandatory legacy authentication", async () => {
  const ctx = fixture({ active: subscriptionModel("openai-codex") });
  ctx.modelRegistry.getApiKeyAndHeaders = async () => ({
    ok: true,
    apiKey: legacyToken(),
    headers: {
      Originator: "overridden",
      ORIGINATOR: null,
      Version: null,
      ACCEPT: null,
      "Content-Type": null,
      "X-Removed": null,
      "X-Keep": "kept",
      Authorization: "Bearer sk-test-not-a-real-key",
      "ChatGPT-Account-ID": null,
    },
  });
  const client = await createCodexApiClient(ctx, {
    fetch: async (input, init) => {
      const request = new Request(input, init);
      for (const name of ["originator", "version", "accept", "x-removed"]) assert.equal(request.headers.has(name), false);
      assert.equal(new Headers(init?.headers).has("content-type"), false);
      assert.equal(request.headers.get("x-keep"), "kept");
      assert.equal(request.headers.get("authorization"), `Bearer ${legacyToken()}`);
      assert.equal(request.headers.get("chatgpt-account-id"), "acct-legacy-test");
      assert.ok([...request.headers.values()].every((value) => value !== "null"));
      assert.equal(init?.redirect, "error");
      return Response.json({ ok: true });
    },
  });
  assert.deepEqual(await client.post("responses", { model: "gpt-test" }), { ok: true });
  assert.equal(client.accountId, "acct-legacy-test");
});

test("a provider can override Pi's default version without appending a second value", async () => {
  const client = new CodexApiClient({
    accessToken: legacyToken(), accountId: "acct-legacy-test", headers: { VERSION: "test-version" },
    fetch: async (_input, init) => Response.json({ version: new Headers(init?.headers).get("version") }),
  });
  assert.deepEqual(await client.get("test"), { version: "test-version" });
});

test("resolved auth base URLs and direct clients reject insecure origins and URL credentials", async () => {
  const ctx = fixture({ active: subscriptionModel("openai-codex") });
  let requests = 0;
  const noNetwork = async () => { requests += 1; return Response.json({}); };
  const userinfo = new URL("https://chatgpt.com/backend-api");
  userinfo.username = "test-user";
  userinfo.password = "test-password";
  for (const baseUrl of [
    "https://api.openai.com/v1",
    "http://chatgpt.com/backend-api",
    "https://chatgpt.com:8443/backend-api",
    "https://chatgpt.com.example/backend-api",
    userinfo.toString(),
  ]) {
    ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: true, apiKey: legacyToken(), baseUrl });
    await assert.rejects(() => createCodexApiClient(ctx, { fetch: noNetwork }), /Refusing to send Codex OAuth credentials/);
    const direct = new CodexApiClient({ accessToken: legacyToken(), accountId: "test", baseUrl, fetch: noNetwork });
    await assert.rejects(() => direct.get("models"), /Refusing to send Codex OAuth credentials/);
  }
  const client = new CodexApiClient({ accessToken: legacyToken(), accountId: "test", fetch: noNetwork });
  await assert.rejects(() => client.get("https://outside.example/path"), /Refusing to send Codex OAuth credentials/);
  assert.equal(requests, 0);
});

test("Fast/detail hooks cover modern and legacy subscriptions, not API-key or third-party traffic", async (t) => {
  const handlers = new Map<string, (event: any, ctx: ExtensionContext) => any>();
  const handle = registerCodexUsageAndFast({
    registerCommand: () => {},
    on: (name: string, handler: (event: any, ctx: ExtensionContext) => any) => handlers.set(name, handler),
  } as unknown as ExtensionAPI, {
    getConfig: () => ({ ...DEFAULT_CODEX_API_CONFIG, fastMode: true, responseVerbosity: "high", usageStatus: true }),
    updateConfig: () => {},
  });
  t.after(() => handlers.get("session_shutdown")?.({}, fixture()));
  const network = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected legacy usage request"); });
  const ctx = fixture();
  const payload = { model: ctx.model.id, text: { format: "plain" }, input: [] };
  assert.deepEqual(await handlers.get("before_provider_request")?.({ payload }, ctx), {
    ...payload, service_tier: "priority", text: { format: "plain", verbosity: "high" },
  });
  assert.deepEqual(payload.text, { format: "plain" }, "hooks do not mutate the provider's original object");
  await handlers.get("after_provider_response")?.({ headers: {
    "x-codex-primary-used-percent": "10",
  } }, ctx);
  assert.deepEqual(handle.getSnapshots(), [], "modern response headers cannot masquerade as legacy quota");
  assert.equal(network.mock.callCount(), 0, "normal modern replies never start legacy quota polling");
  ctx.modelRegistry.isUsingOAuth = () => false;
  assert.equal(await handlers.get("before_provider_request")?.({ payload }, ctx), undefined);
  ctx.model = { ...ctx.model, provider: "anthropic" };
  ctx.modelRegistry.isUsingOAuth = () => true;
  assert.equal(await handlers.get("before_provider_request")?.({ payload }, ctx), undefined);
});

test("modern-only OAuth keeps /codex and status hidden; adding legacy auth enables only its own usage", async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "pi-codex-auth-status-"));
  const authPath = join(temporary, "auth.json");
  await writeFile(authPath, "{}");
  const handlers = new Map<string, (event: any, ctx: ExtensionContext) => any>();
  const commands = new Map<string, any>();
  const handle = registerCodexUsageAndFast({
    registerCommand: (name: string, definition: unknown) => commands.set(name, definition),
    on: (name: string, handler: (event: any, ctx: ExtensionContext) => any) => handlers.set(name, handler),
  } as unknown as ExtensionAPI, {
    getConfig: () => ({ ...DEFAULT_CODEX_API_CONFIG, usageStatus: true, usagePollInterval: 0 }),
    updateConfig: () => {},
  }, { authPath });
  const ctx = fixture({ oauthProviders: ["openai"] });
  const statuses: Array<string | undefined> = [];
  const notices: string[] = [];
  ctx.ui = {
    setStatus: (_key: string, value: string | undefined) => statuses.push(value),
    notify: (value: string) => notices.push(value),
    theme: { fg: (_color: string, value: string) => value },
    addAutocompleteProvider: () => {},
  };
  t.after(async () => {
    await handlers.get("session_shutdown")?.({}, ctx);
    await rm(temporary, { recursive: true, force: true });
  });
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const request = new Request(input, init);
    requests.push(request.url);
    assert.equal(request.headers.get("authorization"), `Bearer ${legacyToken()}`);
    return Response.json({ rate_limit: { primary_window: {
      used_percent: 20, limit_window_seconds: 18000,
    } } });
  });
  await handlers.get("session_start")?.({}, ctx);
  assert.equal(commands.size, 0);
  assert.ok(statuses.every((value) => value === undefined));
  assert.equal(requests.length, 0);
  await assert.rejects(() => handle.refreshUsage(ctx, true), /separate Codex login/);

  const legacy = subscriptionModel("openai-codex");
  ctx.modelRegistry.getModelsOfType = () => [ctx.model, legacy];
  ctx.modelRegistry.isUsingOAuth = () => true;
  await handlers.get("model_select")?.({}, ctx);
  assert.deepEqual([...commands.keys()], ["codex"]);
  assert.ok(statuses.some((value) => value?.includes("Codex 5h 80%")));
  assert.ok(requests.length > 0);
  assert.ok(requests.every((url) => url === "https://chatgpt.com/backend-api/wham/usage"));

  ctx.modelRegistry.getModelsOfType = () => [ctx.model];
  ctx.modelRegistry.isUsingOAuth = (model: Model<Api>) => model.provider === "openai";
  await handlers.get("model_select")?.({}, ctx);
  const before = requests.length;
  for (const args of ["", "usage", "redeem"]) {
    await commands.get("codex").handler(args, ctx);
    assert.match(notices.at(-1) ?? "", /separate Codex login/);
  }
  assert.equal(requests.length, before, "a registered command must recheck OAuth after logout");
  assert.equal(statuses.at(-1), undefined);
});
