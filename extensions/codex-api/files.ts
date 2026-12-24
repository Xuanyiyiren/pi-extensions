import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CodexApiClient } from "./client.ts";
import { MAX_AUDIO_BYTES, mediaExtension, type MediaInput } from "./media.ts";

// Three HTTP requests cost more than inlining a thumbnail. The TTL is local,
// not a claim about server retention or the lifetime of an uploaded file.
const MIN_UPLOAD = 256 * 1024;
const MAX_REFERENCES = 64;
const TTL = 30 * 60_000;
type Endpoint = "responses" | "images/edits";

export function shouldUpload({ data }: MediaInput): boolean {
  return (typeof data === "string" ? Buffer.byteLength(data, "base64") : data.length) >= MIN_UPLOAD;
}

interface Upload {
  controller: AbortController;
  promise: Promise<string | undefined>;
  users: number;
}

// Cancelling a tool detaches only that waiter. Stop the PUT when nobody still needs it.
async function join(upload: Upload, signal: AbortSignal): Promise<string | undefined> {
  upload.users++;
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    if (signal.aborted) abort();
    return await Promise.race([upload.promise, cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
    if (--upload.users === 0 && signal.aborted) upload.controller.abort();
  }
}

export interface AudioRead {
  data: Buffer;
  mimeType: string;
  receipt: string;
}

export class FileReferences {
  private readonly audio = new Map<string, AudioRead>();
  private batchBytes = 0;
  private batchClips = 0;
  private readonly ready = new Map<string, { id: string; expires: number }>();
  private readonly pending = new Map<string, Upload>();
  private readonly disabled = new Set<Endpoint>();
  private readonly lifetime = new AbortController();

  close(): void {
    this.lifetime.abort();
    this.audio.clear();
    this.ready.clear();
    for (const upload of this.pending.values()) upload.controller.abort();
  }

  beginTurn(): void {
    this.batchBytes = this.batchClips = 0;
  }

  // Evict old turns only. Never drop a sibling read in the same batch before
  // the model gets a chance to hear it.
  rememberAudio(id: string, clip: AudioRead): void {
    this.lifetime.signal.throwIfAborted();
    if (this.batchBytes + clip.data.length > MAX_AUDIO_BYTES || this.batchClips >= MAX_REFERENCES) {
      throw new Error("Read at most 64 audio clips and 50 MiB combined in one turn.");
    }
    this.batchBytes += clip.data.length;
    this.batchClips++;
    this.audio.delete(id);
    let size = clip.data.length;
    for (const item of this.audio.values()) size += item.data.length;
    for (const [key, item] of this.audio) {
      if (size <= MAX_AUDIO_BYTES && this.audio.size < MAX_REFERENCES) break;
      this.audio.delete(key);
      size -= item.data.length;
    }
    this.audio.set(id, clip);
  }

  audioRead(id: string): AudioRead | undefined {
    return this.audio.get(id);
  }

  forgetAudio(): void {
    this.audio.clear();
  }

  private async resolve(client: CodexApiClient, input: MediaInput, signal: AbortSignal): Promise<string | undefined> {
    signal.throwIfAborted();
    if (!shouldUpload(input)) return;
    const extension = mediaExtension(input);
    if (!extension) return;
    const hash = createHash("sha256");
    if (typeof input.data === "string") hash.update(input.data, "base64");
    else hash.update(input.data);
    const key = `${input.mimeType}:${hash.digest("hex")}`;
    const cached = this.ready.get(key);
    if (cached && cached.expires > Date.now()) return cached.id;
    this.ready.delete(key);
    let upload = this.pending.get(key);
    if (!upload || upload.controller.signal.aborted) {
      const controller = new AbortController();
      const bytes = typeof input.data === "string" ? Buffer.from(input.data, "base64") : input.data;
      const promise = client.uploadFile(bytes, extension, controller.signal).then((id) => {
        controller.signal.throwIfAborted();
        if (id) {
          if (this.ready.size >= MAX_REFERENCES) this.ready.delete(this.ready.keys().next().value!);
          this.ready.set(key, { id, expires: Date.now() + TTL });
        } else {
          this.disabled.add("responses");
          this.disabled.add("images/edits");
        }
        return id;
      }).finally(() => {
        if (this.pending.get(key)?.controller === controller) this.pending.delete(key);
      });
      upload = { controller, promise, users: 0 };
      this.pending.set(key, upload);
    }
    return join(upload, signal);
  }

  async ids(client: CodexApiClient, endpoint: Endpoint, inputs: MediaInput[], signal?: AbortSignal): Promise<(string | undefined)[]> {
    const batch = new AbortController();
    const combined = AbortSignal.any([this.lifetime.signal, batch.signal, ...(signal ? [signal] : [])]);
    combined.throwIfAborted();
    if (this.disabled.has(endpoint)) return [];
    try {
      // History can contain many more inputs than an edit. Keep older items
      // inline rather than churning the entire cache or starting unbounded PUTs.
      const start = Math.max(0, inputs.length - MAX_REFERENCES);
      const ids: (string | undefined)[] = Array(start).fill(undefined);
      for (let i = start; i < inputs.length && !this.disabled.has(endpoint); i += 4) {
        ids.push(...await Promise.all(inputs.slice(i, i + 4).map((input) => this.resolve(client, input, combined))));
      }
      return ids;
    } finally {
      batch.abort();
    }
  }

  // A Files route can exist without an endpoint accepting its IDs. Don't replay
  // an expensive request; a subsequent explicit call uses the original bytes.
  rejection(endpoint: Endpoint, ids: (string | undefined)[], message: string): string | undefined {
    const mentionsId = ids.some((id) => id && message.includes(id));
    if (!ids.some(Boolean) || (!mentionsId && !/file[_ ](?:id|not_found|expired)/i.test(message))) return;
    for (const [key, entry] of this.ready) if (ids.includes(entry.id)) this.ready.delete(key);
    this.disabled.add(endpoint);
    return "Codex rejected a file reference. No automatic retry; repeat the request to use inline media.";
  }
}

/** One bounded, in-memory scope for the main model and image edits. */
export function createFileReferences(pi: ExtensionAPI) {
  let current: { key: string; accountId: string; files: FileReferences } | undefined;
  const clear = () => {
    current?.files.close();
    current = undefined;
  };
  pi.on("session_shutdown", clear);
  pi.on("session_start", clear);
  pi.on("turn_start", () => current?.files.beginTurn());
  pi.on("session_tree", () => current?.files.forgetAudio());
  pi.on("model_select", ({ model, previousModel }) => {
    if (model.provider !== previousModel?.provider || model.id !== previousModel.id) current?.files.forgetAudio();
  });
  return {
    hasAudio(id: string) {
      return !!current?.files.audioRead(id);
    },
    accountChanged(accountId?: string) {
      if (accountId !== current?.accountId) clear();
    },
    forClient(ctx: ExtensionContext, client: CodexApiClient): FileReferences {
      const key = `${ctx.sessionManager.getSessionId()}:${client.fileScope()}`;
      if (key !== current?.key) {
        clear();
        current = { key, accountId: client.accountId, files: new FileReferences() };
      }
      return current.files;
    },
  };
}
