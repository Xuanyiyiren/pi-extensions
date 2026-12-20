// Normalize native capabilities here. Geometry and action planning consume
// the same desktop model whether the helper is local or reached over SSH.
import type { Args } from "./computer.ts";
import { geometry, isRect, type Monitor, type Point, type Rect } from "./coordinates.ts";
import { elementCoordinates, featureDefaults, type Scope } from "./features.ts";
import type { Target } from "./transport.ts";

export interface DesktopWindow extends Rect { id: string; title: string; pid?: number; owner?: string }
interface AccessibleWindow { id: string; title: string; titleTruncated?: true; provider: "atspi" }
export type WindowInfo = DesktopWindow | AccessibleWindow;
export function sameWindow(a: DesktopWindow, b: DesktopWindow) {
  return a.id === b.id && a.pid === b.pid && a.owner === b.owner;
}
export function waylandWindow(id: unknown): id is `wl:${string}` {
  return typeof id === "string" && /^wl:[a-f0-9]{24}$/.test(id);
}
export interface Focus {
  focusId: string;
  nativeInsert?: boolean;
  textInput?: boolean;
  imeMode?: "native" | "alphanumeric" | "closed" | "unknown";
  window: WindowInfo;
  element?: { role?: string; name?: string; password?: boolean; enabled?: boolean; bounds?: Rect };
}
export interface Desktop {
  platform?: "x11" | "wayland" | "darwin" | "win32";
  windowsTruncated?: boolean;
  /** Wayland exposes a chosen stream, not a global desktop or cursor. */
  portal?: "pending" | "active";
  windowsSessionId?: number;
  monitors: Monitor[];
  cursor?: Point;
  systemCursor?: Point;
  windows?: WindowInfo[];
  activeWindow?: string;
  minimized?: DesktopWindow[];
  controls?: "uia" | "ax" | "atspi";
  nativeText?: boolean;
  capture: boolean;
  mouse: boolean;
  keyboard: boolean;
  focusAvailable: boolean;
  focusError?: string;
  focused?: Focus | (Omit<Focus, "window"> & { window?: undefined });
  listWindows: boolean;
  uia: boolean;
  nativeEvents?: boolean;
  uiaActions?: boolean;
  notes: string[];
}

type Probe = "status" | "windows" | "focus";
type NativeDesktop = Omit<Desktop, "notes"> & { inputMonitoring?: boolean };

// Feature grants are policy, not a promise that the backend can perform an
// operation. Report their intersection without probing applications or CDP.
export interface AccessState { features: Scope; readOnly: boolean; session: string; sharing?: string }
export function capabilities(d: Desktop, target: Target, access?: AccessState) {
  const scope = access?.features ?? featureDefaults(undefined);
  const open = access?.session !== "stopped";
  const input = open && !access?.readOnly;
  const capture = open && scope.capture && d.capture;
  const pointer = input && scope.pointer && d.mouse;
  const focus = open && d.focusAvailable;
  const keyboard = input && focus && scope.keyboard && d.keyboard;
  const nativeText = keyboard && !!d.nativeText;
  // Only Wayland gets its window list from the accessibility provider.
  const windows = open && d.listWindows && (!d.portal || scope.controls);
  const windowManagement = input && windows && !d.portal && scope.windowManagement && (d.platform !== "darwin" || focus);
  const controls = windows && scope.controls && !!(d.controls || d.uia);
  const controlInput = input && controls && (!d.portal || pointer) && (!d.uia || !!d.uiaActions);
  const clipboard = input && !d.portal;
  const events = !target.windowsEvents || d.nativeEvents === true;
  const watch: NonNullable<Args["event"]>[] = [];
  const waitUntil: NonNullable<Args["condition"]>[] = [];
  if (capture) {
    watch.push("changed", "stable");
    waitUntil.push("changed", "stable");
  }
  if (events && focus) {
    watch.push("focusChanged");
    waitUntil.push("focusChanged");
  }
  if (events && windows) {
    watch.push("windowOpened", "windowClosed");
    waitUntil.push("window", "windowGone");
    if (focus || d.portal === "active") {
      watch.push("foregroundChanged");
      waitUntil.push("foreground");
    }
    if (controls) {
      watch.push("controlAppeared", "controlGone", "controlState");
      waitUntil.push("controlAppeared", "controlGone", "controlState");
    }
  }
  const browserInput = input && !d.portal && scope.browserRead && scope.browserInput && windows && focus;
  return {
    capture, pointer, keyboard, focus, windows, windowManagement, controls, controlInput,
    nativeText, verifyText: nativeText && d.platform !== "darwin",
    clipboardRead: clipboard && scope.clipboardRead,
    clipboardWrite: clipboard && scope.clipboardWrite && (d.platform !== "x11" || target.persistent !== false),
    paste: clipboard && keyboard && scope.paste,
    browserRead: open && scope.browserRead ? "unprobed" : false,
    browserInput: browserInput ? "unprobed" : false,
    watch: target.persistent || target.duplex ? watch : [], waitUntil,
  };
}

export function decode(data: Buffer) {
  try {
    return JSON.parse(data.toString("utf8"));
  } catch {
    throw new Error("Invalid desktop helper response");
  }
}

export async function desktop(target: Target, action: Probe, signal: AbortSignal, lease?: string): Promise<Desktop> {
  return desktopResult(target, action, await target.invoke({ action, lease }, signal));
}

export interface Anchor { element: string; bounds: Rect }
export type ResolveElement = (d: Desktop, window?: string, element?: string, signal?: AbortSignal) => Promise<Anchor>;

// Each call gets its own snapshot. Crops and verification can keep measuring
// the same spot even if the input toggles or removes the original control.
export function elementResolver(target: Target, signal: AbortSignal, session: { readonly lease?: string; readonly access?: AccessState }): ResolveElement {
  const anchors = new Map<string, { window: string; anchor: Anchor }>();
  return async (d, window, element, poll = signal) => {
    if (d.portal) throw new Error("Wayland controls have no screen coordinates");
    if (!window || !element || !/^(uia|ax|atspi):[a-f0-9]{24}$/.test(element)) {
      throw new Error("$element.* requires window and a native element from inspect or find");
    }
    if (!capabilities(d, target, session.access).controls) throw new Error("Accessibility controls unavailable or disabled");
    if (!element.startsWith(`${d.controls ?? "uia"}:`)) throw new Error("Wrong element provider. Inspect again.");
    const cached = anchors.get(element);
    if (cached) {
      if (cached.window !== window) throw new Error("Element belongs to a different window. Inspect again.");
      return cached.anchor;
    }
    const guard = geometry(d, { window }).win!;
    const bounds: Rect = decode(await target.invoke({ action: "elementBounds", guard, element, lease: session.lease }, poll));
    poll.throwIfAborted();
    if (!isRect(bounds)) throw new Error("Invalid control bounds. Inspect again.");
    const x = bounds.x + Math.floor(bounds.width / 2), y = bounds.y + Math.floor(bounds.height / 2);
    if (x < guard.x || x >= guard.x + guard.width || y < guard.y || y >= guard.y + guard.height) {
      throw new Error("Control outside window. Inspect again.");
    }
    const anchor = { element, bounds };
    anchors.set(element, { window, anchor });
    return anchor;
  };
}

// Reject unsupported requests before opening the chooser. A preflight error
// is not a denial or revocation of a sharing session.
export function waylandDevices(args: Args, selected: Scope, control: boolean) {
  if (elementCoordinates(args)) throw new Error("Wayland controls have no screen coordinates. Use shared-monitor pixels.");
  const wait = args.event ?? args.condition;
  const windowWait = (wait && !["focusChanged", "changed", "stable"].includes(wait)) ||
    args.steps?.some(step => step.action === "waitUntil" && step.condition !== "focusChanged");
  const target = ["inspect", "find", "control"].includes(args.action);
  const keyboard = ["focus", "key", "type"].includes(args.action);
  const crop = typeof args.captureAfter === "object" ? args.captureAfter : undefined;
  if (!selected.controls && (windowWait || target || args.action === "windows" || (keyboard && args.window))) {
    throw new Error("Computer feature controls is disabled for this session. Wayland windows require AT-SPI controls.");
  }
  if ((args.window !== undefined && (!(target || keyboard || args.action === "waitUntil" || args.action === "watch") || !waylandWindow(args.window)))
    || (target && !args.window) || crop?.window !== undefined || crop?.scope === "window" || args.scope === "window"
    || args.steps?.some(step => step.as !== undefined || (step.window !== undefined && (step.action !== "waitUntil" || !waylandWindow(step.window))))) {
    throw new Error("Wayland window IDs (wl:) identify accessible controls, waits or the current keyboard target, never screen coordinates.");
  }
  if ((wait === "focusChanged" || args.steps?.some(s => s.condition === "focusChanged") || args.action === "focus") && (!control || !selected.keyboard)) {
    throw new Error("Wayland focus requires a keyboard grant.");
  }
  if (args.steps?.some(step => step.method === "paste") || args.method === "paste"
    || ["window", "uia", "clipboard", "browser"].includes(args.action)) {
    throw new Error("Wayland does not support window management, UIA, clipboard or foreground CDP input.");
  }
  if (!selected.capture) throw new Error("Wayland sharing requires the capture feature.");
  if (args.action === "control" && !selected.pointer) throw new Error("Wayland control actions require a pointer grant.");
  return { pointer: control && selected.pointer, keyboard: control && selected.keyboard, controls: selected.controls };
}

export async function startWayland(target: Target, request: ReturnType<typeof waylandDevices>, signal: AbortSignal) {
  const d = desktopResult(target, "status", await target.invoke({ action: "waylandStart", ...request }, signal));
  if (d.portal !== "active" || !d.capture || (d.mouse && !request.pointer) || (d.keyboard && !request.keyboard)
    || (d.listWindows && !request.controls)) {
    throw new Error("Unexpected Wayland portal grant");
  }
  return d;
}

function validLayout(raw: NativeDesktop, action: Probe): boolean {
  if (!Array.isArray(raw?.monitors) || !raw.monitors.every(isRect)) return false;
  if (raw.platform !== "wayland") return raw.portal === undefined && raw.monitors.length > 0;
  if (raw.uia || raw.cursor || raw.windowsSessionId || raw.minimized || raw.focusAvailable !== raw.keyboard
    || raw.controls !== (raw.listWindows ? "atspi" : undefined)) return false;
  if (raw.portal === "pending") {
    return action === "status" && !raw.monitors.length && !raw.mouse && !raw.capture && !raw.keyboard
      && !raw.listWindows && !raw.windows && !raw.focused && raw.activeWindow === undefined;
  }
  const valid = (w: WindowInfo) => !!w && typeof w === "object" && "provider" in w && w.provider === "atspi" && waylandWindow(w.id)
    && typeof w.title === "string" && [...w.title].length <= 240 && (w.titleTruncated === undefined || w.titleTruncated === true)
    && Object.keys(w).every(k => ["id", "title", "titleTruncated", "provider"].includes(k));
  if (raw.windowsTruncated !== undefined && typeof raw.windowsTruncated !== "boolean") return false;
  if (raw.windows !== undefined && (action !== "windows" || !raw.listWindows || !Array.isArray(raw.windows)
    || raw.windows.length > 150 || !raw.windows.every(valid) || new Set(raw.windows.map(w => w.id)).size !== raw.windows.length)) return false;
  if (raw.activeWindow !== undefined && !raw.windows?.some(w => w.id === raw.activeWindow)) return false;
  if (raw.focused && (action !== "focus" || !raw.keyboard || (raw.focused.window && (!raw.listWindows || !valid(raw.focused.window))))) return false;
  // An active Portal has a single stream-local coordinate system.
  return raw.portal === "active" && raw.capture && raw.monitors.length === 1
    && raw.monitors[0].x === 0 && raw.monitors[0].y === 0;
}

export function desktopResult(target: Target, action: Probe, data: Buffer): Desktop {
  const raw: NativeDesktop = decode(data);
  if (!validLayout(raw, action)
    || [raw.capture, raw.mouse, raw.keyboard, raw.focusAvailable, raw.listWindows, raw.uia].some(v => typeof v !== "boolean")
    || (action === "windows" && raw.listWindows && !Array.isArray(raw.windows))) {
    throw new Error("No valid desktop detected");
  }
  // The bridge reports observed capabilities. Permission guidance and the
  // public tool result are owned by the host, not three platform workers.
  const { platform, inputMonitoring, ...state } = raw;
  const d: Desktop = { ...state, platform, notes: [] };
  if (platform === "x11" && !d.mouse) d.notes.push("XTEST unavailable");
  if (d.portal === "pending") d.notes.push("Wayland: start to request sharing on the target desktop. No monitor selected yet.");
  else if (d.portal === "active") {
    d.notes.push("Wayland: use shared-monitor pixels, not window geometry or cursor. Stop via system sharing controls or /computer stop.");
    if (d.listWindows) d.notes.push("AT-SPI windows can be on other monitors. wl: IDs are not screen coordinates or management handles.");
    else d.notes.push("Wayland windows require the controls feature and a local AT-SPI service at session start.");
    if (d.keyboard) d.notes.push("Keyboard requires an unambiguous AT-SPI receiver. Check focus and use focusId.");
  }
  if (d.controls && !["uia", "ax", "atspi"].includes(d.controls)) throw new Error("Invalid control provider");
  if (platform === "darwin") {
    if (!d.capture) d.notes.push("Grant Screen Recording permission");
    if (!d.mouse || !d.focusAvailable) d.notes.push("Grant Accessibility permission");
    if (!inputMonitoring) d.notes.push("Grant Input Monitoring permission for the Esc indicator");
  }
  if (d.windowsSessionId && !d.uia) d.notes.push("UI Automation unavailable");
  target.bindWindowsSession?.(d.windowsSessionId);
  if (action === "windows" && !d.listWindows) throw new Error("Window listing unavailable. " + d.notes.join(" "));
  return d;
}

export function checkedFocus(d: Desktop, args: Pick<Args, "window" | "focusId">, guard?: DesktopWindow) {
  const f = d.focused;
  if (d.focusError) throw new Error(d.focusError);
  if (!d.focusAvailable || !f?.focusId || (d.portal !== "active" && (!f.window?.id || "provider" in f.window || !isRect(f.window)))) {
    throw new Error("No keyboard focus detected. " + d.notes.join(" "));
  }
  // Only Windows can attest an untitled panel owned by the guarded window.
  const owned = d.windowsSessionId && f.window && "owner" in f.window && f.window.owner === args.window && f.window.title === "" && f.window.pid
    && (!guard || f.window.pid === guard.pid);
  if ((args.window !== undefined && args.window !== f.window?.id && !owned)
    || (args.focusId !== undefined && args.focusId !== f.focusId)) {
    throw new Error("Focus changed. Check the last action's focusWindow and focusId or run focus again. A new dialog needs its own window ID.");
  }
  return f;
}

interface FocusHint {
  focusStatus: "stable" | "unavailable" | "observed";
  imeMode?: Focus["imeMode"];
  focusId?: string;
  focusWindow?: string;
  focusChanged?: boolean;
  focusRole?: string;
  textInput?: boolean;
  nativeInsert?: boolean;
}

// Dispatch and post-input focus are separate facts: a dialog may now own
// focus. An inconclusive sample cannot undo input or justify repeating it.
export function observedFocus(raw: unknown, d: Desktop, previous?: string): FocusHint {
  const hint = raw as { focusId?: unknown; window?: unknown; role?: unknown; textInput?: unknown; nativeInsert?: unknown; imeMode?: unknown } | null;
  const stream = d.portal === "active";
  if (typeof hint?.focusId !== "string" || !hint.focusId || hint.focusId.length > 512 || /[\x00-\x1f\x7f-\x9f]/.test(hint.focusId)
    || (stream ? !d.keyboard || (hint.window !== undefined && (!d.listWindows || !waylandWindow(hint.window)))
      : typeof hint.window !== "string" || !/^(?:0x[0-9a-f]+|\d{1,20})$/i.test(hint.window))) return { focusStatus: "unavailable" };
  const { focusId, window: focusWindow, role, textInput, nativeInsert, imeMode } = hint;
  return { focusStatus: "stable", focusId, ...(typeof focusWindow === "string" && { focusWindow }),
    ...(d.windowsSessionId && (imeMode === "closed" || imeMode === "native" || imeMode === "alphanumeric" || imeMode === "unknown") && { imeMode }),
    ...(previous && { focusChanged: previous !== focusId }),
    ...(typeof role === "string" && /^[a-zA-Z.]{1,70}$/.test(role) && { focusRole: role }),
    ...(typeof textInput === "boolean" && { textInput }),
    ...(typeof nativeInsert === "boolean" && { nativeInsert: textInput === true && nativeInsert }),
  };
}
