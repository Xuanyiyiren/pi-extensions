import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { ProviderHeaders } from "@earendil-works/pi-ai";
import { VERSION, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { codexToolsAllowed } from "./auth.ts";

const DEFAULT_CODEX_BASE_URL = "https://chatgpt.com/backend-api";
const CODEX_ORIGIN = "https://chatgpt.com";
const CODEX_AUTH_CLAIM = "https://api.openai.com/auth";

export type CodexFetch = typeof fetch;

export interface CodexApiClientOptions {
  accessToken: string;
  accountId: string;
  modelId?: string;
  baseUrl?: string;
  headers?: ProviderHeaders;
  fetch?: CodexFetch;
}

export class CodexApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = "CodexApiError";
    this.status = status;
    this.body = body;
  }
}

/** OAuth credentials are absent, malformed, or could not be refreshed. */
export class CodexOAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodexOAuthError";
  }
}

function headerValue(headers: ProviderHeaders | undefined, name: string): string | undefined {
  let value: string | undefined;
  for (const [key, item] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === name.toLowerCase()) {
      value = typeof item === "string" && item.trim() ? item : undefined;
    }
  }
  return value;
}

export function extractCodexAccountId(accessToken: string): string {
  try {
    const parts = accessToken.split(".");
    if (parts.length !== 3) throw new Error("not a JWT");
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as {
      [CODEX_AUTH_CLAIM]?: { chatgpt_account_id?: unknown };
    };
    const accountId = payload[CODEX_AUTH_CLAIM]?.chatgpt_account_id;
    if (typeof accountId !== "string" || accountId.length === 0) throw new Error("missing claim");
    return accountId;
  } catch {
    throw new CodexOAuthError("Failed to extract ChatGPT account ID from Codex OAuth token");
  }
}

export function resolveCodexApiRoot(baseUrl = DEFAULT_CODEX_BASE_URL): string {
  const normalized = baseUrl.trim().replace(/\/+$/, "");
  if (normalized.endsWith("/codex/responses")) return normalized.slice(0, -"/responses".length);
  if (normalized.endsWith("/codex")) return normalized;
  return `${normalized}/codex`;
}

function errorMessage(status: number, statusText: string, body: unknown): string {
  const fallback = `Codex API request failed with HTTP ${status}${statusText ? ` ${statusText}` : ""}`;
  if (body && typeof body === "object") {
    const error = (body as { error?: unknown }).error;
    if (typeof error === "string" && error.trim()) return error;
    if (error && typeof error === "object") {
      const message = (error as { message?: unknown }).message;
      if (typeof message === "string" && message.trim()) return message;
    }
    const { message, detail } = body as { message?: unknown; detail?: unknown };
    if (typeof message === "string" && message.trim()) return message;
    if (typeof detail === "string" && detail.trim()) return `${fallback}: ${detail.trim()}`;
  }
  if (typeof body === "string" && body.trim()) return body.trim();
  return fallback;
}

async function responseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function transportErrorCode(error: unknown): string | undefined {
  const values = [
    error,
    error && typeof error === "object" ? (error as { cause?: unknown }).cause : undefined,
  ];
  for (const value of values) {
    if (!value || typeof value !== "object") continue;
    const code = (value as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z0-9_-]+$/.test(code)) return code;
  }
  return undefined;
}

function transportError(method: string, endpoint: string, error: unknown): CodexApiError {
  const path = new URL(endpoint).pathname;
  const code = transportErrorCode(error);
  return new CodexApiError(
    0,
    `Codex network request failed before a response: ${method} ${path}${code ? ` (${code})` : ""}. `
      + "No HTTP status was received, so a generation may or may not have reached ChatGPT. "
      + "Automatic retry was not attempted.",
  );
}

export class CodexApiClient {
  readonly rootUrl: string;
  readonly modelId?: string;
  /** ChatGPT account identity used only for in-memory account-scoped state. */
  readonly accountId: string;
  private readonly accessToken: string;
  private readonly headers: ProviderHeaders;
  private readonly fetchImpl: CodexFetch;

  constructor(options: CodexApiClientOptions) {
    this.rootUrl = resolveCodexApiRoot(options.baseUrl);
    this.modelId = options.modelId;
    this.accessToken = options.accessToken;
    this.accountId = options.accountId;
    this.headers = options.headers ?? {};
    this.fetchImpl = options.fetch ?? fetch;
  }

  private endpoint(path: string): string {
    const root = new URL(`${this.rootUrl}/`);
    const endpoint = new URL(path.replace(/^\/+/, ""), root);
    if (endpoint.origin !== CODEX_ORIGIN || endpoint.origin !== root.origin
      || endpoint.username || endpoint.password) {
      throw new Error(`Refusing to send Codex OAuth credentials to non-ChatGPT endpoint: ${endpoint.origin}`);
    }
    return endpoint.toString();
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    // Codex checks the calling client's version for features such as literature search.
    const headers = new Headers({ originator: "pi", version: VERSION, accept: "application/json" });
    if (body !== undefined) headers.set("content-type", "application/json");
    // ProviderHeaders uses null to suppress a default header, never the literal "null".
    for (const [name, value] of Object.entries(this.headers)) {
      if (value === null) headers.delete(name);
      else headers.set(name, value);
    }
    // Authentication is mandatory and always belongs to the selected Codex account.
    headers.set("authorization", `Bearer ${this.accessToken}`);
    headers.set("chatgpt-account-id", this.accountId);

    const endpoint = this.endpoint(path);
    let response: Response;
    try {
      response = await this.fetchImpl(endpoint, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
        // The destination check must also cover redirects; never forward an
        // authenticated request or its body to an unchecked endpoint.
        redirect: "error",
      });
    } catch (error) {
      signal?.throwIfAborted();
      throw transportError(method, endpoint, error);
    }
    signal?.throwIfAborted();
    const parsed = await responseBody(response);
    signal?.throwIfAborted();
    if (!response.ok) {
      throw new CodexApiError(
        response.status,
        errorMessage(response.status, response.statusText, parsed),
        parsed,
      );
    }
    return parsed as T;
  }

  /** A changed login (even in the same organization) cannot inherit another user's files. */
  fileScope(): string {
    return createHash("sha256").update(JSON.stringify([this.rootUrl, this.accountId, this.accessToken])).digest("hex");
  }

  /** Compare Pi's actual, already resolved Responses request with the current registry login. */
  matchesRequest(baseUrl: string, apiKey: string | undefined): boolean {
    return this.rootUrl === resolveCodexApiRoot() && this.rootUrl === resolveCodexApiRoot(baseUrl)
      && this.accessToken === apiKey && this.accountId === extractCodexAccountId(this.accessToken);
  }

  /** Codex Files: only create/finalize are authenticated. Never log signed URLs or server bodies. */
  async uploadFile(bytes: Buffer, extension: string, signal: AbortSignal): Promise<string | undefined> {
    if (bytes.length > 512 * 1024 * 1024) throw new Error("Codex file exceeds 512 MiB");
    const deadline = (ms: number) => AbortSignal.any([signal, AbortSignal.timeout(ms)]);
    let phase = "create";
    try {
      const created = await this.post<{
        file_id: string; upload_url: string; upload_headers?: Record<string, string>;
      }>("../files", { file_name: `attachment.${extension}`, file_size: bytes.length, use_case: "codex" }, deadline(60_000));
      const id = created.file_id;
      if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,256}$/.test(id)) throw new Error();
      phase = "blob upload";
      const url = new URL(created.upload_url);
      if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash
        || !(url.hostname.endsWith(".oaiusercontent.com") || url.hostname.endsWith(".blob.core.windows.net"))) {
        throw new Error();
      }
      const headers = new Headers({ "x-ms-blob-type": "BlockBlob", "x-ms-client-request-id": randomUUID() });
      for (const [name, value] of Object.entries(created.upload_headers ?? {})) {
        if (/^(?:x-ms-[\w-]+|content-type|content-md5)$/i.test(name) && typeof value === "string") headers.set(name, value);
      }
      signal.throwIfAborted();
      const response = await this.fetchImpl(url, {
        method: "PUT", headers, body: bytes as Buffer<ArrayBuffer>,
        signal: deadline(300_000), credentials: "omit", redirect: "error",
      });
      await response.body?.cancel();
      if (!response.ok) throw new CodexApiError(response.status, "Blob upload failed");
      phase = "finalize";
      const finish = deadline(30_000);
      while (true) {
        const result = await this.post<{ status: string }>(`../files/${id}/uploaded`, {}, finish);
        if (result.status === "success") return id;
        if (result.status !== "retry") throw new Error();
        await delay(250, undefined, { signal: finish });
      }
    } catch (error) {
      signal.throwIfAborted();
      const status = error instanceof CodexApiError ? error.status : undefined;
      // Older deployments without a Files route can still accept inline media.
      if (phase === "create" && (status === 404 || status === 405 || status === 501)) return undefined;
      throw new Error(`Codex file ${phase} failed${status ? ` (HTTP ${status})` : ""}.`);
    }
  }

  async get<T>(path: string, signal?: AbortSignal): Promise<T> {
    return this.request<T>("GET", path, undefined, signal);
  }

  async post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    return this.request<T>("POST", path, body, signal);
  }
}

export interface CodexApiClientContextOptions {
  /** Allow a non-subscription active model to use separately stored Codex OAuth. */
  allowOtherProviders?: boolean;
  fetch?: CodexFetch;
}

function codexOAuthUnavailable(message?: string): CodexOAuthError {
  return new CodexOAuthError(
    `Codex subscription OAuth is unavailable${message ? `: ${message}` : ""}. `
      + "Run /login openai-codex (OpenAI Codex), then retry. "
      + "These backend endpoints require a separate Codex login; /login openai does not authorize them.",
  );
}

function resolveCodexAuthModel(
  ctx: Pick<ExtensionContext, "model" | "modelRegistry">,
  allowOtherProviders: boolean,
) {
  if (ctx.model?.provider === "openai-codex") return ctx.model;
  if (!codexToolsAllowed(ctx, allowOtherProviders)) {
    throw new Error(
      "Codex backend tools require an active openai-codex model or an openai ChatGPT OAuth model. "
        + "Enable Other providers in /99settings to use them from another model.",
    );
  }
  // Match the active ChatGPT model by ID when possible, never by sharing its token.
  // Otherwise use the first registered Codex OAuth model, regardless of command.
  const activeId = ctx.model?.provider === "openai" && ctx.modelRegistry.isUsingOAuth(ctx.model)
    ? ctx.model.id : undefined;
  let fallback: ExtensionContext["model"];
  for (const model of ctx.modelRegistry.getModelsOfType("chat", "openai-codex")) {
    if (model.provider !== "openai-codex" || !ctx.modelRegistry.isUsingOAuth(model)) continue;
    if (!activeId || model.id === activeId) return model;
    fallback ??= model;
  }
  if (!fallback) throw codexOAuthUnavailable();
  return fallback;
}

export async function createCodexApiClient(
  ctx: Pick<ExtensionContext, "model" | "modelRegistry">,
  options: CodexApiClientContextOptions = {},
): Promise<CodexApiClient> {
  const model = resolveCodexAuthModel(ctx, options.allowOtherProviders === true);
  if (!ctx.modelRegistry.isUsingOAuth(model)) {
    throw codexOAuthUnavailable("API-key authentication is not supported");
  }
  const resolved = await ctx.modelRegistry.getApiKeyAndHeaders(model);
  if (!resolved.ok) throw codexOAuthUnavailable(resolved.error);
  if (!resolved.apiKey || resolved.apiKey.startsWith("sk-") || !ctx.modelRegistry.isUsingOAuth(model)) {
    throw codexOAuthUnavailable("a current OAuth login is required");
  }
  const accountId = headerValue(resolved.headers, "chatgpt-account-id")
    ?? extractCodexAccountId(resolved.apiKey);
  const baseUrl = resolved.baseUrl ?? model.baseUrl ?? DEFAULT_CODEX_BASE_URL;
  const endpoint = new URL(resolveCodexApiRoot(baseUrl));
  if (endpoint.origin !== CODEX_ORIGIN || endpoint.username || endpoint.password) {
    throw new Error(`Refusing to send Codex OAuth credentials to non-ChatGPT endpoint: ${endpoint.origin}`);
  }
  return new CodexApiClient({
    accessToken: resolved.apiKey,
    accountId,
    modelId: model.id,
    baseUrl,
    headers: resolved.headers,
    fetch: options.fetch,
  });
}
