import {
  collectWorkspaceFile,
  resolveWorkspaceFiles,
  type WorkspaceFileSystem,
} from "@99percentpeople/pi-workspace-files";
import {
  contentText,
  getSupportedThinkingLevels,
  uuidv7,
  type AssistantMessage,
  type Context,
  type ImageContent,
  type ModelThinkingLevel,
  type OpenAICodexResponsesOptions,
  type OpenAIResponsesOptions,
  type TextContent,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { toolExpansionHint } from "@99percentpeople/pi-shared-settings";
import { Type } from "typebox";
import { stringEnum } from "./schema.ts";
import {
  DEFAULT_CODEX_API_CONFIG,
  type CodexApiConfig,
  type CodexResponseVerbosity,
} from "./config.ts";
import {
  codexToolsAllowed,
  isCodexTextModel,
  type CodexTextModel,
} from "./auth.ts";
import type { CodexUsageHandle } from "./usage.ts";
import { applyResponseVerbosityPayload } from "./payload.ts";
import {
  reusableText,
  streamingSuffix,
  textOutput,
} from "./render.ts";

const MAX_ASK_IMAGES = 5;
const DEFAULT_MAX_OUTPUT_TOKENS = 8192;
const MAX_OUTPUT_TOKENS = 32768;
const CODEX_ASK_SYSTEM_PROMPT = `You are Codex answering a standalone request delegated by another Pi agent.
Answer the request directly and accurately. Use only the prompt and images provided in this request.
Do not assume access to the surrounding conversation, repository, files, or tools unless their relevant contents are included.
If required context is missing, say exactly what is needed.`;

const IMAGE_MIME_TYPES: Record<string, string> = {
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

const ReasoningSchema = stringEnum(
  ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  "Optional reasoning level supported by the selected model. Omit to follow Pi's provider behavior",
);

const OutputSchema = Type.Object({
  type: stringEnum(["object"]),
  properties: Type.Object({}, { additionalProperties: Type.Object({}, { additionalProperties: true }) }),
  required: Type.Array(Type.String(), { uniqueItems: true }),
  additionalProperties: Type.Boolean(),
}, {
  additionalProperties: true,
  description: "Strict JSON Schema for a requested structured answer. Every object must require all its properties and set additionalProperties to false",
});

const VerbositySchema = stringEnum(
  ["auto", "low", "medium", "high"],
  "Per-call answer detail override. Omit to use the /99settings default",
);

export type CodexAskReasoning = ModelThinkingLevel;
export type CodexAskPhase = "selecting-model" | "reading-images" | "asking" | "completed";
export type { CodexTextModel } from "./auth.ts";

export interface CodexAskDetails {
  phase: CodexAskPhase;
  provider?: string;
  model?: string;
  imageCount?: number;
  outputChars?: number;
  stopReason?: string;
}

function phaseLabel(phase: CodexAskPhase): string {
  if (phase === "selecting-model") return "Selecting a logged-in Codex model…";
  if (phase === "reading-images") return "Reading image inputs…";
  if (phase === "asking") return "Waiting for Codex…";
  return "Codex answer completed";
}

function normalizeConversationImage(value: ImageContent): ImageContent | undefined {
  if (!value.data || !value.mimeType.toLowerCase().startsWith("image/")) return undefined;
  if (!value.data.startsWith("data:image/")) {
    return {
      type: "image",
      data: value.data,
      mimeType: value.mimeType.toLowerCase() === "image/jpg" ? "image/jpeg" : value.mimeType,
    };
  }
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(value.data);
  if (!match) return undefined;
  return { type: "image", mimeType: match[1], data: match[2] };
}

function imagesFromContent(content: unknown): ImageContent[] {
  if (!Array.isArray(content)) return [];
  const images: ImageContent[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object" || (item as { type?: unknown }).type !== "image") continue;
    const normalized = normalizeConversationImage(item as ImageContent);
    if (normalized) images.push(normalized);
  }
  return images;
}

function recentConversationImages(ctx: ExtensionContext, count: number): ImageContent[] {
  const images: ImageContent[] = [];
  for (const entry of ctx.sessionManager.buildContextEntries()) {
    if (entry.type === "message" && "content" in entry.message) {
      images.push(...imagesFromContent(entry.message.content));
    } else if (entry.type === "custom_message") {
      images.push(...imagesFromContent(entry.content));
    }
  }
  const selected = images.slice(-count);
  if (selected.length !== count) {
    throw new Error(
      `Requested the last ${count} conversation image${count === 1 ? "" : "s"}, but only ${selected.length} were available`,
    );
  }
  return selected;
}

async function workspaceImage(
  files: WorkspaceFileSystem,
  path: string,
  signal?: AbortSignal,
): Promise<ImageContent> {
  const absolute = files.resolvePath(path);
  const mimeType = IMAGE_MIME_TYPES[files.extname(absolute).toLowerCase()];
  if (!mimeType) throw new Error(`Unsupported image input type: ${path}`);
  const bytes = await collectWorkspaceFile(await files.readFile(absolute, { signal }), { signal });
  return { type: "image", data: bytes.toString("base64"), mimeType };
}

function abbreviatedPrompt(value: unknown): string {
  if (typeof value !== "string" || !value) return "";
  const compact = value.replace(/\s+/g, " ").trim();
  return JSON.stringify(compact.length > 180 ? `${compact.slice(0, 177)}…` : compact);
}

function answerPreview(value: string, maxChars = 320): { text: string; truncated: boolean } {
  const compact = value.replace(/\s+/g, " ").trim();
  const characters = Array.from(compact);
  if (characters.length <= maxChars) return { text: compact, truncated: false };
  return {
    text: `${characters.slice(0, Math.max(0, maxChars - 1)).join("").trimEnd()}…`,
    truncated: true,
  };
}

export function resolveCodexAskModel(
  ctx: Pick<ExtensionContext, "model" | "modelRegistry">,
  allowOtherProviders: boolean,
  requestedModelId?: string,
  settings: Pick<ReturnType<ExtensionAPI["getSettings"]>, "defaultProvider" | "defaultModel"> = {},
): CodexTextModel {
  if (!codexToolsAllowed(ctx, allowOtherProviders)) {
    throw new Error(
      "codex_ask requires an active openai-codex model or an openai ChatGPT OAuth model. "
        + "Enable Other providers in /99settings to use it from another model.",
    );
  }
  const requested = requestedModelId?.trim();
  const active = ctx.model && isCodexTextModel(ctx, ctx.model) ? ctx.model : undefined;
  if (!requested && active) return active;
  const candidates = ctx.modelRegistry.getModelsOfType("chat").filter((model): model is CodexTextModel =>
    isCodexTextModel(ctx, model)
  );
  if (requested) {
    // Exact IDs only. For a bare ID prefer the current subscription, then openai.
    if (active) candidates.unshift(active);
    const qualified = /^(openai|openai-codex)\/(.+)$/.exec(requested);
    const matches = candidates.filter((model) => qualified
      ? model.provider === qualified[1] && model.id === qualified[2]
      : model.id === requested);
    const selected = matches.find((model) => model.provider === (active?.provider ?? "openai")) ?? matches[0];
    if (!selected) {
      throw new Error(
        `Codex model is unavailable or not logged in: ${requested}. `
          + "Use Pi's model list to inspect openai or openai-codex OAuth model IDs; API-key logins are not supported.",
      );
    }
    return selected;
  }
  if (!candidates.length) {
    throw new Error(
      "Codex subscription OAuth is unavailable. Run /login openai and choose Sign in with ChatGPT, "
        + "or use /login openai-codex. API-key logins are not supported.",
    );
  }
  const { defaultProvider, defaultModel } = settings;
  if (defaultModel && (defaultProvider === "openai" || defaultProvider === "openai-codex")) {
    const saved = candidates.find((model) => model.provider === defaultProvider && model.id === defaultModel);
    if (saved) return saved;
    throw new Error(`Pi's default ${defaultProvider}/${defaultModel} is unavailable with OAuth. Select a model with /model or specify model explicitly.`);
  }
  if (candidates.length === 1) return candidates[0];
  const recommendations: CodexTextModel[] = [];
  for (const provider of new Set(candidates.map((model) => model.provider))) {
    const id = ctx.modelRegistry.getProvider(provider)?.getDefaultModelId?.();
    const model = candidates.find((candidate) => candidate.provider === provider && candidate.id === id);
    if (model) recommendations.push(model);
  }
  if (recommendations.length === 1) return recommendations[0];
  throw new Error(
    "Multiple ChatGPT subscription models are available. Save a default with /model or specify model as openai/<id> or openai-codex/<id>.",
  );
}

function structuredOutputPayload(payload: unknown, schema: object): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Cannot apply output_schema to a non-object Responses payload");
  }
  const { text } = payload as { text?: object };
  return {
    ...payload,
    text: {
      ...text,
      format: { name: "codex_output_schema", type: "json_schema", strict: true, schema },
    },
  };
}

function checkStructuredAnswer(answer: string, required: string[]): void {
  // Nested constraints belong to the strict Responses decoder. Don't compile
  // model-supplied patterns or resolve schema references in the Pi process.
  let value: unknown;
  try {
    value = JSON.parse(answer);
  } catch {
    throw new Error("Codex did not return valid JSON for output_schema");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).length !== required.length || required.some((key) => !Object.hasOwn(value, key))) {
    throw new Error("Codex JSON did not match the requested output_schema fields");
  }
}

export async function completeCodexAsk(
  ctx: Pick<ExtensionContext, "modelRegistry">,
  model: CodexTextModel,
  context: Context,
  options: OpenAICodexResponsesOptions,
): Promise<AssistantMessage> {
  const requireOAuth = () => {
    if (!ctx.modelRegistry.isUsingOAuth(model)) {
      throw new Error("codex_ask requires a ChatGPT OAuth login; API-key fallback is not allowed. Sign in again and retry.");
    }
  };
  requireOAuth();
  const guardedPayload: NonNullable<OpenAICodexResponsesOptions["onPayload"]> = async (payload, requestModel) => {
    requireOAuth();
    const replacement = await options.onPayload?.(payload, requestModel);
    requireOAuth();
    return replacement;
  };
  if (model.api === "openai-codex-responses") {
    return ctx.modelRegistry.complete(model, context, { ...options, onPayload: guardedPayload });
  }
  const { textVerbosity, reasoningEffort, reasoningSummary, fetch: fetchImpl = globalThis.fetch, ...shared } = options;
  let blockedRequest: Error | undefined;
  const nativeOptions: OpenAIResponsesOptions = {
    ...shared,
    // The Responses adapter maps an omitted effort to this model's supported Off
    // value. `none` and `textVerbosity` are Codex-only option names.
    reasoningEffort: reasoningEffort === "none" ? undefined : reasoningEffort,
    // A summary with omitted effort would re-enable medium reasoning in Responses.
    reasoningSummary: reasoningEffort === "none" || reasoningSummary === "off"
      ? null : reasoningSummary === "on" ? "auto" : reasoningSummary,
    onPayload: async (payload, requestModel) => {
      const replacement = await guardedPayload(payload, requestModel);
      return applyResponseVerbosityPayload(replacement === undefined ? payload : replacement, textVerbosity ?? "auto");
    },
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      const token = /^Bearer\s+(\S+)$/i.exec(headers.get("authorization") ?? "")?.[1];
      // A stale registry snapshot can still report OAuth after credentials change
      // on disk. Reject an actual OpenAI API key at the last HTTP boundary too.
      if (!ctx.modelRegistry.isUsingOAuth(model) || !token || token.startsWith("sk-")) {
        blockedRequest = new Error("codex_ask refused a non-OAuth request; API-key fallback is not allowed.");
        throw blockedRequest;
      }
      return fetchImpl(input, init);
    },
  };
  const response = await ctx.modelRegistry.complete(model, context, nativeOptions);
  // The OpenAI SDK wraps fetch failures as a generic "Connection error".
  // Preserve the actionable authentication error instead of reporting a network outage.
  if (blockedRequest) throw blockedRequest;
  return response;
}

export function registerCodexAskTool(
  pi: ExtensionAPI,
  getConfig: () => CodexApiConfig = () => DEFAULT_CODEX_API_CONFIG,
  observeRequest?: CodexUsageHandle["observeRequest"],
): void {
  pi.registerTool({
    name: "codex_ask",
    label: "Ask Codex",
    description:
      "Ask a ChatGPT subscription model for a standalone text or vision second opinion through openai ChatGPT OAuth or openai-codex OAuth. Supports structured JSON, translation, rewriting, analysis, and reasoning/detail controls; never uses API-key billing.",
    promptSnippet: "Ask the logged-in Codex subscription for an explicit standalone second opinion",
    promptGuidelines: [
      "Use codex_ask only when the user explicitly asks to consult Codex, requests a Codex second opinion, or delegates a specific translation, rewrite, analysis, or image-understanding task to Codex.",
      "Do not call codex_ask merely because the active model is already Codex; normal assistant responses already use Codex. Never invoke it recursively or automatically for routine work.",
      "The call is standalone and does not receive the Pi conversation or workspace automatically. Put all necessary context, target language, and output format in prompt, while avoiding unrelated secrets or large context dumps.",
      "Omit model unless the user names an exact openai or openai-codex model ID from Pi's model list. Use provider/model-id to disambiguate logins. Omit reasoning, verbosity, and max_output_tokens unless the user requests those controls.",
      "For vision, use image_paths for files or num_last_images_to_include for recent conversation images; never provide both and use the smallest necessary number. Use output_schema only for requested structured JSON.",
    ],
    parameters: Type.Object({
      prompt: Type.String({
        minLength: 1,
        description: "Complete standalone request for Codex, including needed context, target language, and output format",
      }),
      model: Type.Optional(Type.String({
        minLength: 1,
        description: "Exact OAuth model ID, optionally openai/<id> or openai-codex/<id>. Defaults to the active subscription model or Pi's saved default. Specify a model if ambiguous",
      })),
      reasoning: Type.Optional(ReasoningSchema),
      verbosity: Type.Optional(VerbositySchema),
      output_schema: Type.Optional(OutputSchema),
      image_paths: Type.Optional(Type.Array(Type.String({ minLength: 1 }), {
        maxItems: MAX_ASK_IMAGES,
        description: "PNG, JPEG, WebP, or GIF files in the local workspace or, with SSH Remote, anywhere the remote account can read",
      })),
      num_last_images_to_include: Type.Optional(Type.Integer({
        minimum: 1,
        maximum: MAX_ASK_IMAGES,
        description: "Include recent attached/generated conversation images; do not combine with image_paths",
      })),
      max_output_tokens: Type.Optional(Type.Integer({
        minimum: 16,
        maximum: MAX_OUTPUT_TOKENS,
        description: `Requested output cap only when explicitly needed; defaults to ${DEFAULT_MAX_OUTPUT_TOKENS}. Subscription backends may ignore it`,
      })),
    }, { additionalProperties: false }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const config = getConfig();
      if (config.askEnabled === false) {
        throw new Error("codex_ask is disabled in /99settings > Codex API > Tools");
      }
      const schema = params.output_schema;
      if (schema) {
        const fields = Object.keys(schema.properties);
        const required = new Set(schema.required);
        if (schema.additionalProperties !== false || required.size !== fields.length
          || required.size !== schema.required.length || fields.some((key) => !required.has(key))) {
          throw new Error("output_schema must require every property exactly once and set additionalProperties to false");
        }
      }
      const paths = params.image_paths ?? [];
      const recentCount = params.num_last_images_to_include;
      if (paths.length > 0 && recentCount !== undefined) {
        throw new Error("Provide only one of image_paths or num_last_images_to_include");
      }
      const update = (phase: CodexAskPhase, details: Partial<CodexAskDetails> = {}) => onUpdate?.({
        content: [{ type: "text", text: phaseLabel(phase) }],
        details: { phase, ...details } satisfies CodexAskDetails,
      });

      update("selecting-model");
      signal?.throwIfAborted();
      const selected = resolveCodexAskModel(ctx, config.allowOtherProviders, params.model, pi.getSettings());
      const requestedReasoning = params.reasoning;
      if (requestedReasoning && !getSupportedThinkingLevels(selected).includes(requestedReasoning)) {
        throw new Error(`Codex model ${selected.id} does not support ${requestedReasoning} reasoning`);
      }

      let images: ImageContent[] = [];
      if (paths.length > 0) {
        update("reading-images", { model: selected.id, imageCount: paths.length });
        const files = resolveWorkspaceFiles(pi, ctx.cwd);
        images = await Promise.all(paths.map((path) => workspaceImage(files, path, signal)));
      } else if (recentCount !== undefined) {
        update("reading-images", { model: selected.id, imageCount: recentCount });
        images = recentConversationImages(ctx, recentCount);
      }
      if (images.length > 0 && !selected.input.includes("image")) {
        throw new Error(`Codex model ${selected.id} does not accept image input`);
      }

      const verbosity = (params.verbosity ?? config.responseVerbosity) as CodexResponseVerbosity;

      const userContent: Array<TextContent | ImageContent> = [
        { type: "text", text: params.prompt },
        ...images,
      ];
      update("asking", { model: selected.id, imageCount: images.length });
      const response = await completeCodexAsk(
        ctx,
        selected,
        {
          systemPrompt: CODEX_ASK_SYSTEM_PROMPT,
          messages: [{ role: "user", content: userContent, timestamp: Date.now() }],
        },
        {
          maxTokens: params.max_output_tokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
          signal,
          cacheRetention: "none",
          sessionId: uuidv7(),
          serviceTier: config.fastMode ? "priority" : undefined,
          ...(selected.provider === "openai-codex" ? observeRequest?.(ctx) : undefined),
          reasoningEffort: requestedReasoning === "off" ? "none" : requestedReasoning,
          textVerbosity: verbosity === "auto" ? undefined : verbosity,
          onPayload: schema ? (payload) => structuredOutputPayload(payload, schema) : undefined,
        },
      );
      signal?.throwIfAborted();
      if (response.stopReason === "error" || response.stopReason === "aborted") {
        throw new Error(`Codex answer ${response.stopReason === "aborted" ? "aborted" : "failed"}: ${response.errorMessage || "Unknown error"}`);
      }
      const answer = contentText(response.content).trim();
      if (!answer) throw new Error("Codex returned no text answer");
      if (schema) {
        if (response.stopReason !== "stop") throw new Error(`Codex structured answer incomplete: ${response.stopReason}`);
        checkStructuredAnswer(answer, schema.required);
      }
      const output = response.stopReason === "length"
        ? `${answer}\n\n[Codex stopped at an output limit]`
        : answer;
      const details: CodexAskDetails = {
        phase: "completed",
        provider: selected.provider,
        model: selected.id,
        imageCount: images.length,
        outputChars: output.length,
        stopReason: response.stopReason,
      };
      return {
        content: [{ type: "text", text: output }],
        details,
        usage: response.usage,
      };
    },
    renderCall(args, theme, context) {
      const text = reusableText(context);
      const prompt = abbreviatedPrompt(args.prompt);
      const model = typeof args.model === "string" && args.model ? `model=${args.model}` : "";
      const reasoning = typeof args.reasoning === "string" && args.reasoning ? `reasoning=${args.reasoning}` : "";
      const verbosity = typeof args.verbosity === "string" && args.verbosity ? `detail=${args.verbosity}` : "";
      const imageCount = Array.isArray(args.image_paths)
        ? args.image_paths.length
        : typeof args.num_last_images_to_include === "number"
          ? args.num_last_images_to_include
          : 0;
      text.setText(
        theme.fg("toolTitle", theme.bold("codex_ask"))
          + (prompt ? ` ${theme.fg("muted", prompt)}` : "")
          + (model ? ` ${theme.fg("accent", model)}` : "")
          + (reasoning ? ` ${theme.fg("dim", reasoning)}` : "")
          + (verbosity ? ` ${theme.fg("dim", verbosity)}` : "")
          + (args.output_schema ? ` ${theme.fg("dim", "format=json_schema")}` : "")
          + (imageCount ? ` ${theme.fg("dim", `images=${imageCount}`)}` : "")
          + streamingSuffix(theme, context.argsComplete || context.executionStarted || !context.isPartial),
      );
      return text;
    },
    renderResult(result, { expanded, isPartial }, theme, context) {
      const text = reusableText(context);
      const details = result.details as CodexAskDetails | undefined;
      const output = textOutput(result.content);
      if (isPartial) {
        text.setText(theme.fg("warning", phaseLabel(details?.phase ?? "selecting-model")));
        return text;
      }
      if (context.isError || !details) {
        text.setText(output ? theme.fg("error", output) : theme.fg("error", "Codex answer failed"));
        return text;
      }
      if (expanded) {
        text.setText(output ? theme.fg("toolOutput", output) : "");
        return text;
      }
      const preview = answerPreview(output);
      const model = details.model
        ? ` with ${details.provider === "openai" ? "openai/" : ""}${details.model}`
        : "";
      const length = details.outputChars === undefined ? "" : ` · ${details.outputChars.toLocaleString("en-US")} chars`;
      const hint = preview.truncated ? toolExpansionHint(context) : "";
      const expandHint = hint ? theme.fg("muted", " (") + hint + theme.fg("muted", ")") : "";
      const summary = theme.fg("success", `Codex answered${model}`)
        + theme.fg("muted", length)
        + expandHint;
      text.setText(preview.text
        ? `\n${theme.fg("toolOutput", preview.text)}\n${summary}`
        : summary);
      return text;
    },
  });
}
