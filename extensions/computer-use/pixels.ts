import { randomBytes } from "node:crypto";
import { isRect, type Rect } from "./coordinates.ts";
import { decode, type DesktopWindow } from "./desktop.ts";
import type { Comparison, Result } from "./observe.ts";
import type { Target } from "./transport.ts";

export function validatePng(png: Buffer, area: { width: number; height: number }) {
  if (png.length < 24 || !png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
    || png.readUInt32BE(16) !== area.width || png.readUInt32BE(20) !== area.height) {
    throw new Error("Capture dimensions differ from screen geometry. Run status again.");
  }
}

// Measurements are data, never a decision from the remote worker. Apply
// identical thresholds to native RGB and the legacy host PNG path.
export function assess(area: Rect, args: Comparison, measures: { changedPixels: number; changeBounds: Rect | null }[]) {
  const invalid = () => { throw new Error("Invalid desktop pixel measurements"); };
  const inside = (b: Rect, r: Rect) => b.x >= r.x && b.y >= r.y && b.x + b.width <= r.x + r.width && b.y + b.height <= r.y + r.height;
  if (!Array.isArray(measures) || measures.length !== 1 + (args.verifyRegions?.length ?? 0)) invalid();
  function check(index: number, rect: Rect, limits: Comparison) {
    const count = measures[index]?.changedPixels, b = measures[index]?.changeBounds;
    if (!Number.isSafeInteger(count) || count < 0 || (count === 0 ? b !== null : !b || !isRect(b) || !inside(b, rect) ||
        count > b.width * b.height || (count === 1 && b.width * b.height !== 1))) invalid();
    const changed = !!b && count >= (limits.minChangedPixels ?? 1) && b.width >= (limits.minChangedWidth ?? 1)
      && b.height >= (limits.minChangedHeight ?? 1);
    return { changed, changedPixels: count, changeBounds: b && { x: b.x, y: b.y, width: b.width, height: b.height } };
  }
  const full = check(0, area, args);
  if (!args.verifyRegions) return full;
  const regions = args.verifyRegions.map((r, index) => ({ index, ...check(index + 1, r, r) }));
  if (regions.some(r => r.changedPixels > full.changedPixels ||
      (r.changeBounds && (!full.changeBounds || !inside(r.changeBounds, full.changeBounds))))) invalid();
  return { ...full, regions, changed: full.changed && regions.every(r => r.changed) };
}

export type PixelPhase = "begin" | "sample" | "advance" | "finish";
type Capture = Rect & { action: "screenshot"; guard?: DesktopWindow; lease?: string };

// One comparison per public request. The private ID keeps overlapping pixel
// watches independent, even on the same rectangle. It never enters a receipt.
export class TargetPixels {
  private pending?: { id: string; request: Capture };
  constructor(private target: Target, private signal: AbortSignal, private sampling: boolean) {}
  get active() { return !!this.pending; }

  finishPlan(args: Comparison) {
    if (!this.pending) return;
    return { id: this.pending.id, op: "finish", crop: !!args.diffOnly };
  }

  async capture(request: Capture, phase: PixelPhase, args: Comparison, poll: AbortSignal, data: { area: Rect }): Promise<Result> {
    if (!this.target.pixelComparison) throw new Error("Desktop pixel worker disconnected");
    if (phase === "begin") {
      const id = randomBytes(16).toString("hex");
      const regions = args.verifyRegions?.map(({ x, y, width, height }) => ({ x, y, width, height })) ?? [];
      const pixels = { id, op: "begin", sampling: this.sampling, tolerance: args.tolerance ?? 0, regions };
      this.pending = { id, request };
      const ack = await this.target.invoke({ ...request, pixels }, poll);
      if (ack.toString() !== id) throw new Error("Desktop pixel baseline not confirmed");
      return { data };
    }
    if (!this.pending) throw new Error("Missing desktop pixel baseline");
    const { id, request: base } = this.pending;
    if (request.x !== base.x || request.y !== base.y || request.width !== base.width || request.height !== base.height) {
      throw new Error("Capture area moved or resized; use a fixed region for comparison");
    }
    const pixels = phase === "finish" ? this.finishPlan(args) : { id, op: "sample", advance: phase === "advance" };
    const raw = await this.target.invoke({ ...request, pixels }, poll);
    this.pending.request = request;
    return this.result(raw, data, args);
  }

  result(raw: Buffer, data: { area: Rect }, args: Comparison): Result {
    if (!this.sampling) this.pending = undefined;
    const split = raw.indexOf(10);
    if (split < 1 || split > 16384) throw new Error("Invalid desktop pixel response");
    const diff = assess(data.area, args, decode(raw.subarray(0, split)));
    const png = raw.subarray(split + 1);
    if (this.sampling || (args.diffOnly && !diff.changeBounds)) {
      if (png.length) throw new Error("Unexpected desktop image");
      return { data: { ...data, ...diff, ...(!this.sampling && { imageOmitted: true }) } };
    }
    const area = args.diffOnly ? diff.changeBounds! : data.area;
    validatePng(png, area);
    return { data: { ...data, ...diff, ...(args.diffOnly && { comparedArea: data.area, area }) }, png };
  }

  // Retrieve the exact last sample, not another view of a changing desktop.
  async image(crop?: Rect) {
    const { id, request } = this.pending!;
    const png = await this.target.invoke({ ...request, pixels: { id, op: "image", crop: !!crop } }, this.signal);
    this.pending = undefined;
    validatePng(png, crop ?? request);
    return png;
  }

  async discard() {
    if (!this.pending || this.signal.aborted || !this.target.pixelComparison) return;
    const { id, request } = this.pending;
    // Cleanup cannot take another screenshot or replace the original error.
    await this.target.invoke({ ...request, guard: undefined, pixels: { id, op: "discard" } }, this.signal).catch(() => {});
  }
}
