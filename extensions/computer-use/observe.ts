import { setTimeout as delay } from "node:timers/promises";
import { read as decodePng, write as encodePng } from "pngjs/lib/png-sync.js";
import type { Args } from "./computer.ts";
import { isRect, type Rect } from "./coordinates.ts";
import { checkedFocus, sameWindow, waylandWindow, type Desktop, type DesktopWindow, type WindowInfo } from "./desktop.ts";
import { assess, type PixelPhase } from "./pixels.ts";
import type { Target } from "./transport.ts";
import type { Subscription } from "./worker.ts";

export interface WatchRegistration { signal: AbortSignal; ready(): void }

export interface Result { data: object; png?: Buffer }
interface Frame { area: Rect; pixels: Buffer }
export interface Observation {
  readonly persistent?: boolean;
  readonly activeFromWindows: boolean;
  capture(signal?: AbortSignal, phase?: PixelPhase): Promise<Result>;
  probe(action: "status" | "windows" | "focus", signal?: AbortSignal): Promise<Desktop>;
  find(window: string, control: NonNullable<Args["control"]>, signal?: AbortSignal): Promise<{
    window?: DesktopWindow; uia: boolean;
    data: { elements: (Record<string, unknown> & { bounds?: Rect })[]; truncated: boolean;
      scanIncomplete?: boolean; resultsLimited?: boolean; virtualizationPossible?: boolean };
  }>;
}

function bounded(value: number, min: number, max: number, name: string) {
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be ${min}–${max}`);
  return value;
}

type Thresholds = Pick<Args, "minChangedPixels" | "minChangedWidth" | "minChangedHeight">;
export type Comparison = Thresholds & Pick<Args, "tolerance" | "diffOnly"> & { verifyRegions?: (Rect & Thresholds)[] };

function checkThresholds(area: Rect, thresholds: Thresholds) {
  bounded(thresholds.minChangedPixels ?? 1, 1, area.width * area.height, "minChangedPixels");
  bounded(thresholds.minChangedWidth ?? 1, 1, area.width, "minChangedWidth");
  bounded(thresholds.minChangedHeight ?? 1, 1, area.height, "minChangedHeight");
}

export function checkComparison(area: Rect, args: Comparison) {
  // Decoding holds two RGBA frames plus scratch storage. Prefer small crops.
  const size = area.width * area.height;
  if (size > 9_000_000) throw new Error("Pixel comparison is limited to 9 MP. Use a smaller captureAfter region.");
  checkThresholds(area, args);
  if (args.verifyRegions !== undefined) {
    let budget = 9_000_000;
    for (const region of args.verifyRegions) {
      if (!region || ![region.x, region.y, region.width, region.height].every(Number.isSafeInteger) || region.width < 1 || region.height < 1 ||
          region.x < area.x || region.y < area.y || region.x + region.width > area.x + area.width || region.y + region.height > area.y + area.height) {
        throw new Error("Each verifyRegions rectangle must be inside captureAfter");
      }
      checkThresholds(region, region);
      budget -= region.width * region.height;
      if (budget < 0) throw new Error("Combined verifyRegions exceed 9 MP");
    }
  }
  bounded(args.tolerance ?? 0, 0, 254, "tolerance");
}

export function frame(result: Result, args: Comparison): Frame {
  const { area } = result.data as { area: Rect };
  checkComparison(area, args);
  const png = result.png!;
  // The screenshot path already verified the signature and expected geometry.
  // Avoid the decoder's unbounded inflate path for interlaced input.
  if (png.length < 33 || png.toString("ascii", 12, 16) !== "IHDR" || png[28] !== 0) {
    throw new Error("Pixel comparison requires a non-interlaced PNG");
  }
  const { data, width, height } = decodePng(png);
  if (width !== area.width || height !== area.height || data.length !== width * height * 4) {
    throw new Error("Unexpected pixel dimensions");
  }
  return { area, pixels: data };
}

// Compare decoded RGB, not file bytes: ancillary chunks, palettes and PNG
// compression can vary even when every visible pixel is identical.
function compare(before: Frame, after: Frame, args: Comparison) {
  const { x, y, width, height } = before.area;
  const area = after.area;
  if (x !== area.x || y !== area.y || width !== area.width || height !== area.height) {
    throw new Error("Capture area moved or resized; use a fixed region for comparison");
  }
  const a = before.pixels, b = after.pixels, tolerance = args.tolerance ?? 0;
  function measure(rect: Rect) {
    let count = 0, left = rect.width, top = rect.height, right = -1, bottom = -1;
    for (let row = 0; row < rect.height; row++) {
      let i = ((rect.y - y + row) * width + rect.x - x) * 4;
      for (let col = 0; col < rect.width; col++, i += 4) {
        if (Math.abs(a[i] - b[i]) <= tolerance && Math.abs(a[i + 1] - b[i + 1]) <= tolerance
          && Math.abs(a[i + 2] - b[i + 2]) <= tolerance) continue;
        left = Math.min(left, col);
        right = Math.max(right, col);
        top = Math.min(top, row);
        bottom = row;
        count++;
      }
    }
    const changeBounds = count ? { x: rect.x + left, y: rect.y + top, width: right - left + 1, height: bottom - top + 1 } : null;
    return { changedPixels: count, changeBounds };
  }
  return assess(area, args, [area, ...(args.verifyRegions ?? [])].map(measure));
}

export function verified(before: Frame, result: Result, args: Comparison): Result {
  const after = frame(result, args);
  const diff = compare(before, after, args);
  const data = { ...result.data, ...diff };
  return args.diffOnly ? changedImage(data, diff.changeBounds, after) : { data, png: result.png };
}

// Crop only the final sample. A persistent helper still holds its RGB frame
// and will encode the same bounds when the host asks for the image.
function changedImage(data: object, area: Rect | null, after?: Frame): Result {
  if (!area) return { data: { ...data, imageOmitted: true } };
  const info = { ...data, comparedArea: (data as { area: Rect }).area, area };
  if (!after) return { data: info };
  const crop = { width: area.width, height: area.height, data: Buffer.alloc(area.width * area.height * 4) };
  for (let row = 0; row < area.height; row++) {
    const offset = ((area.y - after.area.y + row) * after.area.width + area.x - after.area.x) * 4;
    after.pixels.copy(crop.data, row * area.width * 4, offset, offset + area.width * 4);
  }
  return { data: info, png: encodePng(crop) };
}

// Match the canonical roles returned by windows/focus.rs. A typo must not
// turn a controlGone wait into a successful absence check.
const uiaRoles = new Set(("Button Calendar CheckBox ComboBox Edit Hyperlink Image ListItem List Menu MenuBar MenuItem " +
  "ProgressBar RadioButton ScrollBar Slider Spinner StatusBar Tab TabItem Text ToolBar ToolTip Tree TreeItem " +
  "Custom Group Thumb DataGrid DataItem Document SplitButton Window Pane Header HeaderItem Table TitleBar " +
  "Separator SemanticZoom AppBar").split(" "));

export function uiaSelector(control: NonNullable<Args["control"]>) {
  if (control.role === undefined) return control;
  if (typeof control.role !== "string") throw new Error("Invalid UIA role");
  const short = control.role.replace(/^ControlType\./, "");
  if (!uiaRoles.has(short)) throw new Error("Invalid UIA role. Use the role from inspect, e.g. ControlType.Button or Button.");
  return { ...control, role: `ControlType.${short}` };
}

// A provider can expose only the currently realized portion of a collection.
// Request this evidence for item or unqualified searches. This flag is an
// internal scan option, not a property to match against a returned control.
export function uiaQuery(control: NonNullable<Args["control"]>) {
  const item = !control.role || ["ControlType.ListItem", "ControlType.TreeItem", "ControlType.DataItem"].includes(control.role);
  return item ? { ...control, checkCollections: true } : control;
}

type ControlCondition = "controlAppeared" | "controlGone" | "controlState";
function isControl(condition: unknown): condition is ControlCondition {
  return condition === "controlAppeared" || condition === "controlGone" || condition === "controlState";
}
export function validWindow(window: string, windows: boolean) {
  return typeof window === "string" && (/^[1-9]\d{0,19}$/.test(window) || (!windows && (/^0x[0-9a-f]{1,8}$/i.test(window) || waylandWindow(window))));
}

function controlWait(condition: ControlCondition, window: string | undefined, control: Args["control"], windows: boolean, timing: Timing): EventWait {
  if (!window) throw new Error("Control waits require a window ID");
  if (!control || (!control.name && !control.automationId)) throw new Error("Specify an exact control name or automationId");
  const { name, automationId, role, enabled, selected, toggle } = control;
  if (Object.keys(control).some(k => !["name", "automationId", "role", "enabled", "selected", "toggle"].includes(k)) ||
      [name, automationId].some(s => s !== undefined && (typeof s !== "string" || !s.trim() || s.length > 160)) ||
      (role !== undefined && (typeof role !== "string" || !role.trim() || role.length > 80)) ||
      [enabled, selected].some(b => b !== undefined && typeof b !== "boolean") ||
      (toggle !== undefined && !["On", "Off", "Indeterminate"].includes(toggle))) throw new Error("Invalid control selector");
  const state = enabled !== undefined || selected !== undefined || toggle !== undefined;
  if (state !== (condition === "controlState")) throw new Error("Only controlState requires enabled, selected or toggle");
  return { condition, window, control: windows ? uiaSelector(control) : control, ...timing };
}

interface Timing { timeoutMs: number; intervalMs: number; stableMs?: number }
export interface EventWait extends Timing {
  condition: NonNullable<Args["condition"]> | "foregroundChanged";
  // Internal pre-input baseline for a sequence binding, never a tool argument.
  excludeIds?: string[];
  bindControl?: boolean;
  control?: Args["control"];
  title?: string;
  window?: string;
  focusId?: string;
}

export function visual(wait?: EventWait) {
  return wait?.condition === "changed" || wait?.condition === "stable";
}

// A watch requires a transition from its own baseline. A queue barrier
// checks the current state and may succeed without any transition.
export function waitSpec(args: Args, windows: boolean, declared?: ReadonlySet<string>): EventWait | undefined {
  const watch = args.action === "watch";
  if (!watch && args.action !== "waitUntil") return;
  const { title, window, event } = args;
  const condition = !watch ? args.condition : event === "windowOpened" ? "window" : event === "windowClosed" ? "windowGone" : event;
  if (!condition) throw new Error(watch ? "Specify a watch event" : "Specify a waitUntil condition");
  const allowed = ["action", watch ? "event" : "condition", "timeoutMs", "intervalMs"];
  const only = (...fields: string[]) => {
    const extra = Object.keys(args).find(k => !allowed.includes(k) && !fields.includes(k));
    if (extra) throw new Error(`Unexpected ${condition} wait field: ${extra}`);
  };
  const pixels = condition === "changed" || condition === "stable";
  const timing = {
    timeoutMs: bounded(args.timeoutMs ?? 5000, 50, 30_000, "timeoutMs"),
    intervalMs: args.intervalMs === undefined ? 0 : bounded(args.intervalMs, 50, 5000, "intervalMs"),
  };
  if (pixels) {
    only("captureAfter", "minChangedPixels", "minChangedWidth", "minChangedHeight", "tolerance",
      ...(condition === "stable" ? ["stableMs"] : ["verifyRegions", "diffOnly"]));
    if (!args.captureAfter) throw new Error("Specify captureAfter for a visual wait");
    return { condition, ...timing, ...(condition === "stable" && { stableMs: bounded(args.stableMs ?? 500, 50, 30_000, "stableMs") }) };
  }
  if (window !== undefined && !validWindow(window, windows) && !declared?.has(window)) {
    throw new Error(isControl(condition) ? "Control waits require a window ID" : "Invalid wait window ID");
  }
  if (isControl(condition)) {
    only("window", "control");
    return controlWait(condition, window, args.control, windows, timing);
  }
  if (condition === "focusChanged") {
    only(...(watch ? [] : ["focusId"]));
    if (!watch && !args.focusId) throw new Error("Specify the previous focusId");
    return { condition, ...timing, ...(!watch && { focusId: args.focusId }) };
  }
  if (!["window", "windowGone", "foreground", "foregroundChanged"].includes(condition)) throw new Error("Unknown wait condition");
  only("window", "title");
  if (title !== undefined && (typeof title !== "string" || !title.trim() || title.length > 240)) throw new Error("Invalid wait title");
  if (condition !== "foregroundChanged" && !window && !title) throw new Error("Specify a window ID or title substring");
  return { condition, title, window, ...timing };
}

interface Prior { ids?: Set<string>; focusId?: string; foreground?: string; root?: DesktopWindow }

export function matches(w: WindowInfo, spec: EventWait) {
  return !spec.excludeIds?.includes(w.id) && (!spec.window || w.id === spec.window) &&
    (!spec.title || w.title.toLowerCase().includes(spec.title.toLowerCase()));
}

async function windowsMatching(spec: EventWait, observe: Observation, requireComplete: boolean, signal?: AbortSignal) {
  const d = await observe.probe("windows", signal);
  if (!d.listWindows || !d.windows) throw new Error("Window listing unavailable");
  if (spec.window && !!d.portal !== waylandWindow(spec.window)) throw new Error("Wait window belongs to a different backend");
  if (requireComplete && (d.windowsTruncated ?? d.windows.length + (d.minimized?.length ?? 0) >= 150)) throw new Error("Window list truncated; cannot verify change");
  if (requireComplete && spec.title && d.windows.some(w => "titleTruncated" in w && w.titleTruncated
    && (!spec.window || w.id === spec.window) && !matches(w, spec))) {
    throw new Error("Window title truncated; use the observed ID to verify change");
  }
  return d.windows.filter(w => matches(w, spec));
}

// Win32 and Wayland can have an active window without a focused field.
async function activeWindow(observe: Observation, signal?: AbortSignal) {
  const d = await observe.probe("windows", signal);
  if (!d.listWindows || !d.windows) throw new Error("Window observation unavailable");
  return d.windows.find(w => w.id === d.activeWindow);
}

async function controlSample(spec: EventWait, observe: Observation, prior: Prior, signal?: AbortSignal) {
  // Resolve a unique identity *before* testing state. Filtering by state on
  // the provider would hide duplicates or turn a state change into absence.
  const { enabled, selected, toggle, ...identity } = spec.control!;
  const { data, window, uia } = await observe.find(spec.window!, identity, signal);
  if (prior.root && (!window || !sameWindow(prior.root, window))) throw new Error("Control window changed. Inspect again.");
  prior.root ??= window;
  if (data.truncated !== false || data.scanIncomplete || data.resultsLimited) throw new Error("Control scan incomplete; cannot verify condition");
  const fields = Object.entries(identity);
  if (data.elements.some(item => !item?.role || (item.bounds !== undefined && !isRect(item.bounds)) ||
      fields.some(([k, v]) => item[k] !== v))) throw new Error("Invalid control search result");
  // UIA also reports collapsed/offscreen nodes to find. A hidden menu item
  // cannot satisfy an appearance wait. Wayland has no screen bounds at all.
  const visible = uia ? data.elements.filter(item => item.bounds) : data.elements;
  if (spec.bindControl && data.virtualizationPossible) throw new Error("Cannot bind a control from a possibly virtualized collection");
  if ((spec.bindControl ? data.elements : visible).length > 1) throw new Error("Ambiguous control selector. Specify a unique name, role or automationId.");
  const item = visible[0];
  const gone = spec.condition === "controlGone";
  if (gone && !item && data.virtualizationPossible) throw new Error("Control scan incomplete; cannot verify disappearance");
  const matched = gone ? !item : !!item && Object.entries({ enabled, selected, toggle }).every(([k, v]) => v === undefined || item[k] === v);
  return { matched, data: { window: window ?? { id: spec.window }, control: item ?? null } };
}

// An invalidation cannot prove a match. Subscribe first, then establish the
// baseline under the same grants and guards as every subsequent observation.
async function beforeWait(spec: EventWait, observe: Observation): Promise<Prior> {
  if (spec.control) {
    const prior: Prior = {};
    if ((await controlSample(spec, observe, prior)).matched) throw new Error("Control condition already met before input. Inspect again.");
    return prior;
  } else if (spec.condition === "window" || spec.condition === "windowGone") {
    const prior = await windowsMatching(spec, observe, true);
    if (spec.condition === "window") return { ids: new Set(prior.map(w => w.id)) };
    if (!prior.length) throw new Error("No matching window to close before input");
  } else if (spec.condition === "foregroundChanged" && observe.activeFromWindows) {
    const window = await activeWindow(observe);
    if (!window) throw new Error("Cannot identify a unique active window before input");
    return { foreground: window.id };
  } else if (!visual(spec)) {
    const focus = checkedFocus(await observe.probe("focus"), {});
    if (spec.condition === "foregroundChanged" && !focus.window) throw new Error("Cannot identify foreground window");
    return { focusId: focus.focusId, foreground: focus.window?.id };
  }
  return {};
}

class Changes {
  signals = 0;
  private dirty = false;
  private error?: Error;
  private wake?: () => void;
  pulse = () => { this.signals++; this.dirty = true; this.wake?.(); };
  fail(error: Error) { this.error = error; this.wake?.(); }
  check() { if (this.error) throw this.error; }
  async next(ms: number, signal: AbortSignal, subscription: Subscription) {
    signal.throwIfAborted();
    if (!this.error && !this.dirty) {
      const { promise, resolve } = Promise.withResolvers<void>();
      const wake = () => resolve();
      const timer = setTimeout(wake, Math.ceil(ms));
      this.wake = wake;
      signal.addEventListener("abort", wake, { once: true });
      await promise;
      signal.removeEventListener("abort", wake);
      clearTimeout(timer);
      this.wake = undefined;
    }
    signal.throwIfAborted();
    this.check();
    // Re-arm *before* reading. A change during the probe remains pending.
    if (!this.dirty) return false;
    this.dirty = false;
    subscription.arm();
    return true;
  }
}

export async function observeCondition(target: Target, args: Comparison, spec: EventWait, signal: AbortSignal,
  observe: Observation, lease: string | undefined, event?: Args["event"], registration?: WatchRegistration): Promise<Result> {
  const watch = event !== undefined;
  const stop = registration ? AbortSignal.any([signal, registration.signal]) : signal;
  stop.throwIfAborted();
  if (watch && !target.persistent) throw new Error("watch requires a persistent desktop worker (duplex SSH)");
  const changes = new Changes();
  let sub: Subscription | undefined;
  try {
    if (!visual(spec) && target.persistent && target.listen) {
      const action = spec.control ? "inspect" : spec.condition === "focusChanged" ? "focus" : "windows";
      sub = await target.listen({ action, watchWindow: spec.control ? spec.window : undefined, lease }, signal, changes.pulse);
      if (target.windowsEvents ? sub.source !== (spec.control ? "uia" : "winEvent") : !["atspi", "x11", "ax", "sample"].includes(sub.source)) {
        throw new Error("Invalid desktop subscription");
      }
      if (sub.source === "sample") { await sub.result; sub = undefined; }
      else {
        void sub.result.then(() => changes.fail(new Error("Desktop event subscription ended")), error => changes.fail(error));
      }
    } else if (watch && !visual(spec)) throw new Error("Desktop event subscription unavailable");
    stop.throwIfAborted();
    const prior = watch && !visual(spec) ? await beforeWait(spec, observe) : {};
    stop.throwIfAborted();
    changes.check();
    if (watch && !visual(spec)) registration?.ready();
    const { capture, data } = await observeSamples(args, spec, signal, stop, observe, prior, changes, sub, watch, registration);
    return { data: { ...capture?.data, ...data, ...(watch && { event }) }, png: capture?.png };
  } finally {
    sub?.cancel();
  }
}

async function observeSamples(args: Comparison, spec: EventWait, signal: AbortSignal, stop: AbortSignal, observe: Observation,
  prior: Prior, changes: Changes, sub: Subscription | undefined, watch: boolean, registration?: WatchRegistration) {
  const { condition, timeoutMs, intervalMs } = spec;
  const start = performance.now();
  const elapsed = () => performance.now() - start;
  let samples = watch && !visual(spec) ? 1 : 0, quietSince = 0;
  let baseline: Frame | undefined, lastChanged: Frame | undefined;
  let bounds: Rect | null = null;
  let advance = false;
  let capture: Result | undefined;
  let focus: ReturnType<typeof checkedFocus> | undefined;
  let details: object = {};
  let matched = false;
  // Cancel one-shot reads at the deadline. Killing an in-flight shared
  // worker instead would revoke its portal grant or X11 selection.
  const deadline = observe.persistent ? undefined : AbortSignal.timeout(timeoutMs);
  const poll = deadline ? AbortSignal.any([signal, deadline]) : signal;
  async function sample() {
    if (visual(spec)) {
      capture = await observe.capture(poll, !samples ? "begin" : advance ? "advance" : "sample");
      // Native samples carry measurements only. For stable, advance to the
      // last significant change, not every frame with subthreshold noise.
      const current = capture.png ? frame(capture, args) : undefined;
      if (!samples) {
        baseline = current;
        quietSince = elapsed();
      } else {
        const diff = current ? compare(baseline!, current, args) : capture.data as ReturnType<typeof compare>;
        // Keep measurements on the capture so the original area can't overwrite a final crop.
        if (current) capture.data = { ...capture.data, ...diff };
        if (args.diffOnly) {
          bounds = diff.changeBounds;
          lastChanged = bounds ? current : undefined;
        }
        advance = condition === "stable" && diff.changed;
        if (condition === "changed") matched = diff.changed;
        else if (advance) {
          baseline = current;
          quietSince = elapsed();
        } else matched = elapsed() - quietSince >= spec.stableMs!;
      }
    } else if (spec.control) {
      ({ matched, data: details } = await controlSample(spec, observe, prior, poll));
    } else if (condition === "window" || condition === "windowGone") {
      const windows = await windowsMatching(spec, observe, condition === "windowGone", poll);
      const found = windows.find(w => !prior.ids?.has(w.id));
      matched = condition === "window" ? !!found : !found;
      details = { window: found ?? null };
    } else if (observe.activeFromWindows && condition !== "focusChanged") {
      const window = await activeWindow(observe, poll);
      matched = !!window && window.id !== prior.foreground && matches(window, spec);
      details = { window: window ?? null };
    } else {
      const d = await observe.probe("focus", poll);
      if (d.focusError) { details = { window: null, focusId: null }; return; }
      focus = checkedFocus(d, {});
      if (condition === "focusChanged") matched = focus.focusId !== (prior.focusId ?? spec.focusId);
      else {
        if (!focus.window) throw new Error("Cannot identify foreground window");
        matched = focus.window.id !== prior.foreground && matches(focus.window, spec);
      }
      details = { focusId: focus.focusId, window: focus.window };
    }
  }
  // Native events sleep until a change. One late reconciliation covers a
  // provider missing a notification. No periodic reads unless requested.
  const reconcile = timeoutMs - Math.min(150, timeoutMs / 5);
  let finalRead = false;
  try {
    while (elapsed() < timeoutMs) {
      if (samples) {
        const now = elapsed(), left = timeoutMs - now;
        if (sub) {
          const ms = Math.min(intervalMs || left, left, finalRead ? left : Math.max(0, reconcile - now));
          const signalled = await changes.next(ms, stop, sub);
          if (!signalled && !intervalMs && finalRead) break;
          if ((!signalled && !intervalMs) || elapsed() >= reconcile) finalRead = true;
        } else {
          // Probe once early, then back off. Don't sleep through a short
          // deadline or the end of a requested quiet period.
          const next = spec.stableMs ? quietSince + spec.stableMs - now : samples === 1 ? 50 : 250;
          const ms = intervalMs || Math.min(250, next, now < reconcile ? reconcile - now : left);
          await delay(Math.ceil(Math.min(ms, left)), undefined, { signal: stop });
          if (ms >= left) break; // A timer can wake just shy of the deadline.
        }
        if (elapsed() >= timeoutMs) break;
      }
      stop.throwIfAborted();
      await sample();
      samples++;
      stop.throwIfAborted();
      changes.check();
      if (elapsed() >= timeoutMs) { matched = false; break; }
      if (watch && visual(spec) && samples === 1) registration?.ready();
      if (matched) break;
    }
  } catch (error) {
    stop.throwIfAborted();
    if (!deadline?.aborted) throw error;
  }
  stop.throwIfAborted();
  if (args.diffOnly && capture) capture = changedImage(capture.data, bounds, lastChanged);
  return { capture, data: { ...details, source: sub?.source ?? "sample", signals: changes.signals,
    condition, matched, timedOut: !matched, waitedMs: Math.round(elapsed()), samples } };
}
