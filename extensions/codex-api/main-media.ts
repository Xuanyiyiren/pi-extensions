import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { Api, Model, Provider, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { createReadToolDefinition, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveWorkspaceFiles } from "@99percentpeople/pi-workspace-files";
import { createCodexApiClient, resolveCodexApiRoot } from "./client.ts";
import { shouldUpload, type AudioRead, type createFileReferences, type FileReferences } from "./files.ts";
import { dataUrl, isAudioPath, workspaceAudio, type MediaInput } from "./media.ts";

const CODEX = "openai-codex";
const ASTRA = "gpt-6.3-astra";
type References = ReturnType<typeof createFileReferences>;
type ReadTool = ReturnType<typeof createReadToolDefinition>;
type Item = Record<string, unknown>;

function isCodex(ctx: ExtensionContext): boolean {
  const model = ctx.model;
  return model?.provider === CODEX && model.api === "openai-codex-responses"
    && resolveCodexApiRoot(model.baseUrl) === resolveCodexApiRoot() && ctx.modelRegistry.isUsingOAuth(model);
}

function withAudio(
  pi: ExtensionAPI, read: ReadTool, references: References, available: (ctx: ExtensionContext) => boolean,
): ReadTool {
  return {
    ...read,
    async execute(id, params, signal, update, ctx) {
      if (!isAudioPath(params.path)) return read.execute(id, params, signal, update, ctx);
      signal?.throwIfAborted();
      if (!available(ctx)) throw new Error(`Native audio requires ${CODEX}/${ASTRA} with Codex OAuth.`);
      if (id.includes("/")) throw new Error("Use read directly for audio, not inside a nested tool call.");
      if (params.offset != null || params.limit != null) throw new Error("Read audio as a whole file without offset or limit.");
      const workspace = resolveWorkspaceFiles(pi, ctx.cwd);
      const client = await createCodexApiClient(ctx);
      const files = references.forClient(ctx, client);
      const clip = await workspaceAudio(workspace, params.path, signal);
      signal?.throwIfAborted();
      const receipt = `Read ${clip.mimeType} (${clip.data.length} bytes). Audio is not saved in history; read again if needed.`;
      files.rememberAudio(id, { ...clip, receipt });
      return { content: [{ type: "text", text: receipt }], structuredContent: receipt, details: undefined };
    },
  };
}

function hasMedia(context: TranscriptContext, references: References): boolean {
  return context.messages.some((message) => {
    if (message.role !== "user" && message.role !== "toolResult") return false;
    if (message.role === "toolResult" && !message.isError && references.hasAudio(message.toolCallId)) return true;
    return Array.isArray(message.content) && message.content.some((part) => part.type === "image" && shouldUpload(part));
  });
}

// Only match an actual successful read that survived tool_result and context hooks.
// Neither user text nor paths from a saved transcript are file access instructions.
function audioReads(context: TranscriptContext, files: FileReferences) {
  const reads = new Map<string, AudioRead>();
  for (const message of context.messages) {
    if (message.role !== "toolResult" || message.toolName !== "read" || message.isError) continue;
    const clip = files.audioRead(message.toolCallId);
    if (!clip || message.content.length !== 1 || message.content[0].type !== "text" || message.content[0].text !== clip.receipt) continue;
    const [callId] = message.toolCallId.split("|");
    reads.set(callId, clip);
  }
  return reads;
}

interface Attachment {
  media: MediaInput;
  apply(id: string | undefined): void;
}

function imagePart(part: Item, attachments: Attachment[]): Item {
  if (part?.type !== "input_image" || typeof part.image_url !== "string" || part.file_id !== undefined) return part;
  const prefix = /^data:(image\/(?:jpeg|jpg|png|gif|webp));base64,/i.exec(part.image_url);
  if (!prefix) return part;
  const media = { mimeType: prefix[1].toLowerCase().replace("image/jpg", "image/jpeg"), data: part.image_url.slice(prefix[0].length) };
  if (!shouldUpload(media)) return part;
  const copy = { ...part };
  attachments.push({ media, apply(id) {
    if (!id) return;
    delete copy.image_url;
    copy.file_id = id;
  } });
  return copy;
}

function prepareMedia(body: Item, context: TranscriptContext, files: FileReferences) {
  const reads = body.model === ASTRA ? audioReads(context, files) : undefined;
  const attachments: Attachment[] = [];
  const input = (body.input as Item[]).map((item) => {
    if (item?.role === "user" && Array.isArray(item.content)) {
      return { ...item, content: item.content.map((part) => imagePart(part, attachments)) };
    }
    if (item?.type !== "function_call_output" && item?.type !== "custom_tool_call_output") return item;
    if (Array.isArray(item.output)) return { ...item, output: item.output.map((part) => imagePart(part, attachments)) };
    if (typeof item.call_id !== "string" || !reads) return item;
    const clip = reads.get(item.call_id);
    if (!clip || clip.receipt !== item.output) return item;
    reads.delete(item.call_id);
    const copy = { ...item };
    attachments.push({ media: clip, apply(id) {
      copy.output = [id ? { type: "input_audio", file_id: id } : { type: "input_audio", audio_url: dataUrl(clip) }];
    } });
    return copy;
  });
  return { input, attachments };
}

interface RequestMedia {
  files: FileReferences;
  ids: (string | undefined)[];
  audio: boolean;
}

/** Add media after Pi's normal payload hooks, with the actual request login, URL and signal.
 * A before_provider_request handler alone cannot see these and Pi catches its errors. */
function mediaOptions(
  ctx: ExtensionContext, model: Model<Api>, context: TranscriptContext,
  options: SimpleStreamOptions, references: References, sent: (request: RequestMedia) => void,
): SimpleStreamOptions {
  return {
    ...options,
    // Pi 1.11 pools sockets by session + account, not backend + credential.
    // Use its normal SSE path for media so a previous socket cannot receive it.
    transport: "sse",
    maxRetries: 0,
    fetch: (input, init) => (options.fetch ?? fetch)(input, { ...init, redirect: "error" }),
    async onPayload(payload, requestModel) {
      const body = (await options.onPayload?.(payload, requestModel) ?? payload) as Item;
      if (body?.model !== model.id || !Array.isArray(body.input)) return body;
      const checkLogin = async () => {
        options.signal?.throwIfAborted();
        const client = await createCodexApiClient(ctx);
        if (!isCodex(ctx) || model.id !== ctx.model?.id || options.signal !== ctx.signal
          || options.sessionId !== ctx.sessionManager.getSessionId() || !client.matchesRequest(model.baseUrl, options.apiKey)) {
          throw new Error("Codex login, model or backend changed while preparing attachments. Read the file again.");
        }
        return client;
      };
      const client = await checkLogin();
      const files = references.forClient(ctx, client);
      const { input, attachments } = prepareMedia(body, context, files);
      if (!attachments.length) return body;
      const media = attachments.map((part) => part.media);
      const ids = await files.ids(client, "responses", media, options.signal);
      if (references.forClient(ctx, await checkLogin()) !== files) throw new Error("Codex attachment scope changed.");
      options.signal?.throwIfAborted();
      attachments.forEach((part, i) => part.apply(ids[i]));
      sent({ files, ids, audio: media.some((part) => part.mimeType.startsWith("audio/")) });
      return { ...body, input };
    },
  };
}

export function registerMainMedia(pi: ExtensionAPI, references: References): void {
  let provider: Provider | undefined;
  let readInstalled = false;
  let request: RequestMedia | undefined;
  const audioAvailable = (ctx: ExtensionContext) => !!provider && ctx.model?.id === ASTRA && isCodex(ctx)
    && ctx.modelRegistry.getRegisteredNativeProvider(CODEX) === provider;

  const install = (ctx: ExtensionContext) => {
    if (!isCodex(ctx)) return;
    if (!provider) {
      // Don't displace another extension's provider. Use Pi's own provider, not a
      // copy of its catalog or a separate Responses implementation. Pi layers
      // models.json over native providers and still owns OAuth, SSE and WebSocket.
      if (ctx.modelRegistry.getRegisteredProviderIds().includes(CODEX)) return;
      const base = builtinProviders().find((item) => item.id === CODEX);
      if (!base) return;
      provider = {
        ...base,
        streamSimple(model, context, options) {
          if (options?.signal && options.signal === ctx.signal && options.sessionId === ctx.sessionManager.getSessionId()
            && model.provider === CODEX && model.api === "openai-codex-responses" && model.id === ctx.model?.id
            && isCodex(ctx) && hasMedia(context, references)) {
            options = mediaOptions(ctx, model, context, options, references, (media) => { request = media; });
          }
          return base.streamSimple(model, context, options);
        },
      };
      pi.registerProvider(provider);
    }
    if (readInstalled || !audioAvailable(ctx)) return;
    const read = pi.getAllTools().find((item) => item.name === "read");
    if (!read) return;
    const active = pi.getActiveTools();
    const wrap = (tool: ReadTool) => {
      readInstalled = true;
      return withAudio(pi, tool, references, audioAvailable);
    };
    // SSH can acquire read after startup. Let it keep the definition and wrap
    // its local/remote dispatch, regardless of which package was loaded first.
    pi.events.emit("@99percentpeople/pi-workspace-files/wrap-read-v1", wrap);
    if (!readInstalled && read.sourceInfo.source === "builtin" && !sshCommand()) {
      pi.registerTool(wrap(createReadToolDefinition(ctx.cwd, { autoResizeImages: pi.getSettings().images?.autoResize })));
    }
    if (readInstalled && !active.includes("read") && pi.getActiveTools().includes("read")) pi.setActiveTools(active);
  };
  const sshCommand = () => pi.getCommands().find((cmd) => cmd.name === "ssh" || cmd.name === "ssh-connect");
  pi.on("session_start", (_event, ctx) => install(ctx));
  pi.on("model_select", (_event, ctx) => install(ctx));
  pi.on("tool_call", (event) => {
    // A stock or old SSH reader would decode the bytes as UTF-8 into the log.
    // Leave unrelated custom readers and their own access policies alone.
    if (readInstalled || event.toolName !== "read" || typeof event.input.path !== "string" || !isAudioPath(event.input.path)) return;
    const source = pi.getAllTools().find((tool) => tool.name === "read")?.sourceInfo;
    const ssh = sshCommand();
    if (source?.source !== "builtin" && source?.path !== ssh?.sourceInfo.path) return;
    const reason = `Native audio requires Pi's built-in ${CODEX}/${ASTRA} with Codex OAuth.`;
    return { block: true, reason: ssh ? `${reason} Update SSH Remote for audio reads.` : reason };
  });
  pi.on("before_agent_start", ({ systemPromptOptions }, ctx) => {
    if (!provider) install(ctx); // Login can become available without a model change.
    if (readInstalled && audioAvailable(ctx) && systemPromptOptions.selectedTools.includes("read")) {
      systemPromptOptions.promptGuidelines.push("Use read directly for native WAV, MP3, M4A, WebM or Ogg audio (whole file, up to 50 MiB). Do not treat audio as text.");
    }
  });
  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant" || !request) return;
    const { files, ids, audio } = request;
    request = undefined;
    if (!message.errorMessage && !message.diagnostics?.length) return;
    const redact = (text: string) => {
      let safe = text.replace(/data:(?:audio|image)\/[^\s,]+,[-\w+/=]+/gi, "[media]");
      for (const id of ids) if (id) safe = safe.replaceAll(id, "[file]");
      return safe;
    };
    let errorMessage = message.errorMessage;
    if (errorMessage) {
      const rejection = files.rejection("responses", ids, errorMessage);
      if (!rejection && audio && /audio/i.test(errorMessage) && /invalid|unsupported|not supported|unknown|too (?:long|large)/i.test(errorMessage)) {
        files.forgetAudio(); // Do not poison all subsequent prompts with the rejected clip.
      }
      errorMessage = rejection ?? redact(errorMessage);
    }
    const diagnostics = message.diagnostics?.map(({ error, ...info }) => error
      ? { ...info, error: { ...error, message: redact(error.message), stack: error.stack && redact(error.stack) } }
      : info);
    return { message: { ...message, errorMessage, diagnostics } };
  });
  pi.on("session_shutdown", (_event, ctx) => {
    if (provider && ctx.modelRegistry.getRegisteredNativeProvider(CODEX) === provider) pi.unregisterProvider(CODEX);
    provider = undefined;
    request = undefined;
    readInstalled = false;
  });
}
