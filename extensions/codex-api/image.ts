import type { ImageContent } from "@earendil-works/pi-ai";
import {
  collectWorkspaceFile,
  resolveWorkspaceFiles,
  type WorkspaceFileSystem,
} from "@99percentpeople/pi-workspace-files";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { stringEnum } from "./schema.ts";
import { createCodexApiClient } from "./client.ts";
import {
  DEFAULT_CODEX_API_CONFIG,
  type CodexApiConfig,
  type CodexImageQuality,
} from "./config.ts";
import {
  reusableText,
  streamingSuffix,
  textOutput,
} from "./render.ts";

const MAX_REFERENCE_IMAGES = 5;
const MIN_IMAGE_PIXELS = 655_360;
const MAX_IMAGE_PIXELS = 8_294_400;
const MAX_IMAGE_EDGE = 3_840;

const ImageQualitySchema = stringEnum(
  ["auto", "low", "medium", "high"],
  "Per-call quality override. Omit to use the /99settings default; override only when the user explicitly asks for a draft or quality level",
);

const IMAGE_MIME_TYPES: Record<string, string> = {
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

export type CodexImagePhase =
  | "preparing"
  | "authenticating"
  | "reading-references"
  | "generating"
  | "saving"
  | "completed";

type ImageFormat = "png" | "gif";

export interface CodexImageDetails {
  phase: CodexImagePhase;
  savedPath?: string;
  background?: "transparent" | "opaque" | "auto";
  size?: string;
}

interface ImageResponse {
  data?: Array<{ b64_json?: unknown }>;
  background?: unknown;
  size?: unknown;
}

interface ImageReference {
  image_url: string;
}

function sanitizeFilePart(value: string): string {
  const sanitized = value.replace(/[^a-zA-Z0-9_-]/g, "_");
  return sanitized || "generated_image";
}

export function normalizeCodexImageSize(value?: string): string {
  const normalized = value?.trim().toLowerCase() || "auto";
  if (normalized === "auto") return normalized;
  const match = /^([1-9]\d*)x([1-9]\d*)$/.exec(normalized);
  if (!match) {
    throw new Error("Image size must be auto or WIDTHxHEIGHT, for example 1536x1024");
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  const pixels = width * height;
  if (width % 16 !== 0 || height % 16 !== 0) {
    throw new Error("Codex image width and height must both be divisible by 16");
  }
  if (width > MAX_IMAGE_EDGE || height > MAX_IMAGE_EDGE) {
    throw new Error(`Codex image width and height must not exceed ${MAX_IMAGE_EDGE}px`);
  }
  if (Math.max(width, height) / Math.min(width, height) > 3) {
    throw new Error("Codex image aspect ratio must be between 1:3 and 3:1");
  }
  if (pixels < MIN_IMAGE_PIXELS || pixels > MAX_IMAGE_PIXELS) {
    throw new Error(
      `Codex image size must contain between ${MIN_IMAGE_PIXELS.toLocaleString("en-US")} and ${MAX_IMAGE_PIXELS.toLocaleString("en-US")} pixels`,
    );
  }
  return `${width}x${height}`;
}

function outputPath(
  files: WorkspaceFileSystem,
  toolCallId: string,
  format: ImageFormat,
  requested?: string,
): string {
  const path = requested?.trim() || `output/codex-images/${sanitizeFilePart(toolCallId)}.${format}`;
  const absolute = files.resolvePath(path);
  const extension = files.extname(absolute).toLowerCase();
  if (extension === `.${format}`) return absolute;
  if (extension === ".gif" || extension === ".png") {
    throw new Error(`output_path must end in .${format} for this request. Set gif only for GIF output.`);
  }
  return `${absolute}.${format}`;
}

async function assertDoesNotExist(
  files: WorkspaceFileSystem,
  path: string,
  signal?: AbortSignal,
): Promise<void> {
  if (await files.exists(path, { signal })) {
    throw new Error(`Refusing to overwrite existing image: ${path}`);
  }
}

async function imageDataUrl(
  files: WorkspaceFileSystem,
  path: string,
  signal?: AbortSignal,
): Promise<string> {
  const absolute = files.resolvePath(path);
  const mimeType = IMAGE_MIME_TYPES[files.extname(absolute).toLowerCase()];
  if (!mimeType) throw new Error(`Unsupported reference image type: ${path}`);
  const bytes = await collectWorkspaceFile(
    await files.readFile(absolute, { signal }),
    { signal },
  );
  return `data:${mimeType};base64,${bytes.toString("base64")}`;
}

function conversationImageDataUrl(value: ImageContent): string | undefined {
  if (!value.data || !value.mimeType.toLowerCase().startsWith("image/")) return undefined;
  if (value.data.startsWith("data:image/")) return value.data;
  const mimeType = value.mimeType.toLowerCase() === "image/jpg" ? "image/jpeg" : value.mimeType;
  return `data:${mimeType};base64,${value.data}`;
}

function imagesFromContent(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const images: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object" || (item as { type?: unknown }).type !== "image") continue;
    const dataUrl = conversationImageDataUrl(item as ImageContent);
    if (dataUrl) images.push(dataUrl);
  }
  return images;
}

function recentConversationImages(ctx: ExtensionContext, count: number): ImageReference[] {
  const images: string[] = [];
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
  return selected.map((image_url) => ({ image_url }));
}

function firstImage(response: ImageResponse, format: ImageFormat): Buffer {
  const value = response.data?.[0]?.b64_json;
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Codex image API returned no image data");
  }
  // An unsupported GIF request may come back as a still PNG. Never label it
  // as animation, change the destination after preflight, or generate again.
  const bytes = Buffer.from(value, "base64");
  const matches = format === "gif"
    ? /^GIF8[79]a$/.test(bytes.toString("latin1", 0, 6))
    : bytes.toString("hex", 0, 8) === "89504e470d0a1a0a";
  if (!matches) {
    throw new Error(`Codex did not return the requested ${format.toUpperCase()} format. Nothing saved; no automatic retry.`);
  }
  return bytes;
}

function imagePhaseLabel(phase: CodexImagePhase): string {
  if (phase === "preparing") return "Preparing image request…";
  if (phase === "authenticating") return "Authenticating with Codex…";
  if (phase === "reading-references") return "Reading reference images…";
  if (phase === "generating") return "Waiting for Codex image generation…";
  if (phase === "saving") return "Saving generated image…";
  return "Image completed";
}

export function registerCodexImageTool(
  pi: ExtensionAPI,
  getConfig: () => CodexApiConfig = () => DEFAULT_CODEX_API_CONFIG,
): void {
  pi.registerTool({
    name: "codex_image",
    label: "Codex Image",
    description:
      "Generate or edit a PNG or short GIF with up to five reference images. Requires separate openai-codex OAuth; openai ChatGPT sign-in alone is insufficient. Uses the /99settings image model (default gpt-image-2.5-flare), never API-key billing.",
    promptSnippet: "Generate or edit static images and short GIF animations through the Codex subscription",
    promptGuidelines: [
      "Use codex_image for requested raster images or edits with openai-codex OAuth. Other active providers need Other providers enabled unless using openai ChatGPT OAuth; its token is not used for images.",
      "Load the gpt-image-prompts skill before generating or editing images or GIFs. It covers framing, exact text, precise edits, transparent cutouts, and seamless loops.",
      "For a new image, omit both reference fields. For an edit, use referenced_paths for files or num_last_images_to_include for recent attached/generated conversation images; never provide both.",
      "Omit size and quality unless explicitly requested. Describe the intended aspect ratio and framing in the prompt; exact output dimensions are not guaranteed.",
      "Choose the background and format from the intended use. Honor explicit preferences and preserve unrelated details in edits. Use transparent_background for cutouts and overlays. Use gif for short loops or simple motion; otherwise keep PNG. For GIF edits, use a regular still-image sprite sheet, not the GIF itself.",
      "Keep codex_image paths inside the local workspace. With SSH Remote active, use remote paths, including absolute paths and parent directories. Never overwrite an existing asset; report the saved path.",
    ],
    parameters: Type.Object({
      prompt: Type.String({
        minLength: 1,
        description: "Detailed image generation or editing prompt",
      }),
      referenced_paths: Type.Optional(Type.Array(Type.String({ minLength: 1 }), {
        maxItems: MAX_REFERENCE_IMAGES,
        description: "PNG, JPEG, WebP, or GIF paths on the active host for an edit",
      })),
      num_last_images_to_include: Type.Optional(Type.Integer({
        minimum: 1,
        maximum: MAX_REFERENCE_IMAGES,
        description: "Use the smallest number of recent attached or generated conversation images needed for an edit; do not combine with referenced_paths",
      })),
      size: Type.Optional(Type.String({
        minLength: 1,
        pattern: "^(auto|[1-9][0-9]*x[1-9][0-9]*)$",
        description: "Requested size as WIDTHxHEIGHT only when required. Edges must be divisible by 16 and at most 3840px, aspect ratio 1:3 to 3:1, total 655360 to 8294400 pixels. The backend may ignore size; describe the desired composition in the prompt too.",
      })),
      quality: Type.Optional(ImageQualitySchema),
      transparent_background: Type.Optional(Type.Boolean({
        description: "Choose true for an isolated asset to place over other content, false for an opaque backdrop, or omit to let the image model decide",
      })),
      gif: Type.Optional(Type.Object({
        frame_count: Type.Optional(Type.Integer({ minimum: 2, maximum: 16 })),
        frame_duration_ms: Type.Optional(Type.Integer({ minimum: 20, maximum: 2000 })),
      }, {
        additionalProperties: false,
        description: "Choose for short animations, e.g. a looping loading indicator. Use {} for defaults (9 frames, 200 ms each); omit for still PNG. Experimental; depends on backend support",
      })),
      output_path: Type.Optional(Type.String({
        minLength: 1,
        description: "New .png path (.gif with gif); defaults under output/codex-images on the active host",
      })),
    }, { additionalProperties: false }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const config = getConfig();
      if (config.imageEnabled === false) {
        throw new Error("codex_image is disabled in /99settings > Codex API > Tools");
      }
      const gif = params.gif;
      const format = gif ? "gif" : "png";
      const references = params.referenced_paths ?? [];
      const recentImageCount = params.num_last_images_to_include;
      if (references.length > MAX_REFERENCE_IMAGES) {
        throw new Error(`referenced_paths accepts at most ${MAX_REFERENCE_IMAGES} images`);
      }
      if (references.length > 0 && recentImageCount !== undefined) {
        throw new Error("Provide only one of referenced_paths or num_last_images_to_include");
      }
      const operation = references.length === 0 && recentImageCount === undefined ? "generate" : "edit";
      const files = resolveWorkspaceFiles(pi, ctx.cwd);
      const savedPath = outputPath(files, toolCallId, format, params.output_path);
      const quality: CodexImageQuality = params.quality ?? config.imageQuality ?? "auto";
      const size = normalizeCodexImageSize(params.size);
      const update = (phase: CodexImagePhase) => onUpdate?.({
        content: [{ type: "text", text: imagePhaseLabel(phase) }],
        details: {
          phase,
          savedPath,
        },
      });
      update("preparing");
      await assertDoesNotExist(files, savedPath, signal);
      update("authenticating");
      const client = await createCodexApiClient(ctx, {
        allowOtherProviders: config.allowOtherProviders,
      });
      let images: ImageReference[] | undefined;
      if (references.length > 0) {
        update("reading-references");
        images = await Promise.all(
          references.map(async (path) => ({ image_url: await imageDataUrl(files, path, signal) })),
        );
      } else if (recentImageCount !== undefined) {
        update("reading-references");
        images = recentConversationImages(ctx, recentImageCount);
      }
      if (gif && images?.some(({ image_url }) => /^data:image\/gif[;,]/i.test(image_url))) {
        throw new Error("For GIF edits, provide the frames as a regular still-image sprite sheet, not a GIF reference");
      }
      const background = params.transparent_background === undefined
        ? "auto" : params.transparent_background ? "transparent" : "opaque";
      const request = {
        prompt: params.prompt,
        background,
        ...(gif && {
          output_format: "gif",
          frame_count: gif.frame_count,
          frame_duration_ms: gif.frame_duration_ms,
        }),
        model: config.imageModel ?? DEFAULT_CODEX_API_CONFIG.imageModel,
        quality,
        size,
      };
      update("generating");
      const response = images === undefined
        ? await client.post<ImageResponse>("images/generations", request, signal)
        : await client.post<ImageResponse>("images/edits", { ...request, images }, signal);
      const bytes = firstImage(response, format);
      update("saving");
      await files.mkdir(files.dirname(savedPath), { signal });
      // Generation can take a long time. Do not overwrite an asset created
      // since the initial preflight check while the request was in flight.
      await assertDoesNotExist(files, savedPath, signal);
      await files.writeFile(savedPath, bytes, { signal });
      const details: CodexImageDetails = { phase: "completed", savedPath };
      if (response.background === "transparent" || response.background === "opaque" || response.background === "auto") {
        details.background = response.background;
      }
      if (typeof response.size === "string" && /^\d{1,5}x\d{1,5}$/.test(response.size)) details.size = response.size;
      const info = [details.size, details.background && `background: ${details.background}`].filter(Boolean);
      const label = format === "gif" ? "GIF" : "image";
      const message = `${operation === "edit" ? "Edited" : "Generated"} ${label} saved to ${savedPath}`;
      return {
        content: [
          { type: "text", text: info.length ? `${message} (${info.join(", ")})` : message },
          { type: "image", data: bytes.toString("base64"), mimeType: `image/${format}` },
        ],
        details,
      };
    },
    renderCall(args, theme, context) {
      const text = reusableText(context);
      const references = Array.isArray(args.referenced_paths)
        ? args.referenced_paths
        : [];
      const recentImageCount = typeof args.num_last_images_to_include === "number"
        ? args.num_last_images_to_include
        : undefined;
      const operation = references.length > 0 || recentImageCount !== undefined ? "edit" : "generate";
      const prompt = typeof args.prompt === "string" && args.prompt
        ? JSON.stringify(args.prompt)
        : "";
      const referencePaths = references.filter((path): path is string => typeof path === "string");
      const referenceParameter = referencePaths.length > 0
        ? `references=[${referencePaths.map((path) => JSON.stringify(path)).join(", ")}]`
        : "";
      const recentParameter = recentImageCount !== undefined ? `recent=${recentImageCount}` : "";
      const sizeParameter = typeof args.size === "string" && args.size ? `size=${args.size}` : "";
      const qualityParameter = typeof args.quality === "string" && args.quality
        ? `quality=${args.quality}`
        : "";
      const outputParameter = typeof args.output_path === "string" && args.output_path
        ? `output=${JSON.stringify(args.output_path)}`
        : "";
      text.setText(
        theme.fg("toolTitle", theme.bold("codex_image"))
          + (operation ? ` ${theme.fg("accent", operation)}` : "")
          + (prompt ? ` ${theme.fg("muted", prompt)}` : "")
          + (referenceParameter ? ` ${theme.fg("dim", referenceParameter)}` : "")
          + (recentParameter ? ` ${theme.fg("dim", recentParameter)}` : "")
          + (sizeParameter ? ` ${theme.fg("dim", sizeParameter)}` : "")
          + (qualityParameter ? ` ${theme.fg("dim", qualityParameter)}` : "")
          + (typeof args.transparent_background === "boolean"
            ? ` ${theme.fg("dim", `background=${args.transparent_background ? "transparent" : "opaque"}`)}` : "")
          + (args.gif ? ` ${theme.fg("dim", `gif=${args.gif.frame_count ?? 9}×${args.gif.frame_duration_ms ?? 200}ms`)}` : "")
          + (outputParameter ? ` ${theme.fg("muted", outputParameter)}` : "")
          + streamingSuffix(
              theme,
              context.argsComplete || context.executionStarted || !context.isPartial,
            ),
      );
      return text;
    },
    renderResult(result, { isPartial }, theme, context) {
      const text = reusableText(context);
      const details = result.details as CodexImageDetails | undefined;
      const output = textOutput(result.content);
      if (isPartial) {
        text.setText(theme.fg("warning", imagePhaseLabel(details?.phase ?? "preparing")));
        return text;
      }
      if (context.isError || !details) {
        text.setText(output ? theme.fg("error", output) : theme.fg("error", "Codex image request failed"));
        return text;
      }
      text.setText(output ? theme.fg("toolOutput", output) : "");
      return text;
    },
  });
}
