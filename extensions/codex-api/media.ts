import { collectWorkspaceFile, type WorkspaceFileData, type WorkspaceFileSystem } from "@99percentpeople/pi-workspace-files";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

const IMAGE_TYPES: Record<string, string> = {
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

const AUDIO_TYPES: Record<string, string> = {
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".webm": "audio/webm",
  ".ogg": "audio/ogg",
};
const MEDIA_TYPES = { ...IMAGE_TYPES, ...AUDIO_TYPES };
export const MAX_AUDIO_BYTES = 50 * 1024 * 1024;

export function isAudioPath(path: string): boolean {
  const dot = path.lastIndexOf(".");
  return dot >= 0 && Object.hasOwn(AUDIO_TYPES, path.slice(dot).toLowerCase());
}

/** Workspace bytes stay binary; recent images are already base64 in Pi's history. */
export interface MediaInput {
  mimeType: string;
  data: Buffer | string;
}

export function base64(input: MediaInput): string {
  return typeof input.data === "string" ? input.data : input.data.toString("base64");
}

export function dataUrl(input: MediaInput): string {
  return `data:${input.mimeType};base64,${base64(input)}`;
}

export async function workspaceImage(files: WorkspaceFileSystem, path: string, signal?: AbortSignal): Promise<MediaInput> {
  const absolute = files.resolvePath(path);
  const mimeType = IMAGE_TYPES[files.extname(absolute).toLowerCase()];
  if (!mimeType) throw new Error(`Unsupported image input type: ${path}`);
  const data = await collectWorkspaceFile(await files.readFile(absolute, { signal }), { signal });
  return { mimeType, data };
}

async function* boundedAudio(source: WorkspaceFileData) {
  let remaining = MAX_AUDIO_BYTES;
  for await (const chunk of source instanceof Uint8Array ? [source] : source) {
    remaining -= chunk.byteLength;
    if (remaining < 0) throw new Error("Audio exceeds 50 MiB; provide a shorter clip.");
    yield chunk;
  }
}

// Catch obvious mismatches locally. Codec, duration and combined decoded size
// are checked by Responses; never transcode, truncate, or substitute a transcript.
function matchesContainer(mimeType: string, data: Buffer): boolean {
  const header = data.toString("latin1", 0, 12);
  switch (mimeType) {
    case "audio/wav": return /^(RIFF|RF64|RIFX)....WAVE$/s.test(header);
    case "audio/mpeg": return header.startsWith("ID3") || (data[0] === 0xff && (data[1] & 0xe0) === 0xe0);
    case "audio/mp4": return header.slice(4, 8) === "ftyp";
    case "audio/webm": return data.toString("hex", 0, 4) === "1a45dfa3";
    case "audio/ogg": return header.startsWith("OggS");
    default: return false;
  }
}

export async function workspaceAudio(files: WorkspaceFileSystem, path: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const absolute = files.resolvePath(path);
  const mimeType = AUDIO_TYPES[files.extname(absolute).toLowerCase()];
  if (!mimeType) throw new Error(`Unsupported audio input type: ${path}`);
  const source = await files.readFile(absolute, { signal });
  const data = await collectWorkspaceFile(boundedAudio(source), { signal });
  if (!matchesContainer(mimeType, data)) throw new Error(`Empty or invalid ${mimeType} input: ${path}`);
  return { data, mimeType };
}

function conversationImage(item: unknown): MediaInput | undefined {
  if (!item || typeof item !== "object") return;
  const { type, data, mimeType } = item as Record<string, unknown>;
  if (type !== "image" || typeof data !== "string" || !data || typeof mimeType !== "string" || !/^image\//i.test(mimeType)) return;
  const match = data.startsWith("data:") ? /^data:(image\/[^;,]+);base64,(.+)$/is.exec(data) : undefined;
  if (data.startsWith("data:") && !match) return;
  const mime = (match?.[1] ?? mimeType).toLowerCase();
  return { mimeType: mime === "image/jpg" ? "image/jpeg" : mime, data: match?.[2] ?? data };
}

export function recentConversationImages(ctx: ExtensionContext, count: number): MediaInput[] {
  const entries = ctx.sessionManager.buildContextEntries();
  const selected: MediaInput[] = [];
  for (let i = entries.length - 1; i >= 0 && selected.length < count; i--) {
    const entry = entries[i];
    const content = entry.type === "message" && "content" in entry.message ? entry.message.content
      : entry.type === "custom_message" ? entry.content : undefined;
    if (!Array.isArray(content)) continue;
    for (let j = content.length - 1; j >= 0 && selected.length < count; j--) {
      const image = conversationImage(content[j]);
      if (image) selected.push(image);
    }
  }
  if (selected.length !== count) {
    throw new Error(`Requested the last ${count} conversation image${count === 1 ? "" : "s"}, but only ${selected.length} were available`);
  }
  return selected.reverse();
}

export function mediaExtension(input: MediaInput): string | undefined {
  return Object.keys(MEDIA_TYPES).find((key) => MEDIA_TYPES[key] === input.mimeType)?.slice(1);
}
