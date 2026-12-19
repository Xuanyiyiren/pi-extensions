// Normalize native capabilities here. Geometry and action planning consume
// the same desktop model whether the helper is local or reached over SSH.
import type { Args } from "./computer.ts";
import { isRect, type Monitor, type Point, type Rect } from "./coordinates.ts";
import type { Scope } from "./features.ts";
import type { Target } from "./transport.ts";

export interface DesktopWindow extends Rect { id: string; title: string; pid?: number; owner?: string }
export interface Focus {
  focusId: string;
  nativeInsert?: boolean;
  textInput?: boolean;
  imeMode?: "native" | "alphanumeric" | "closed" | "unknown";
  window: DesktopWindow;
  element?: { role?: string; name?: string; password?: boolean; enabled?: boolean; bounds?: Rect };
}
export interface Desktop {
  /** Wayland exposes a chosen stream, not a global desktop or cursor. */
  portal?: "pending" | "active";
  windowsSessionId?: number;
  monitors: Monitor[];
  cursor?: Point;
  systemCursor?: Point;
  windows?: DesktopWindow[];
  minimized?: DesktopWindow[];
  controls?: "uia" | "ax" | "atspi";
  nativeText?: boolean;
  capture: boolean;
  mouse: boolean;
  keyboard: boolean;
  focusAvailable: boolean;
  focused?: Focus | (Omit<Focus, "window"> & { window?: undefined });
  listWindows: boolean;
  uia: boolean;
  nativeEvents?: boolean;
  uiaActions?: boolean;
  notes: string[];
}

type Probe = "status" | "windows" | "focus";
type NativeDesktop = Omit<Desktop, "notes"> & { platform?: string; inputMonitoring?: boolean };

export function decode(data: Buffer) {
  try {
    return JSON.parse(data.toString("utf8"));
  } catch {
    throw new Error("Invalid desktop helper response");
  }
}

export async function desktop(target: Target, action: Probe, signal: AbortSignal): Promise<Desktop> {
  return desktopResult(target, action, await target.invoke({ action }, signal));
}

// Reject unsupported requests before opening the chooser. A preflight error
// is not a denial or revocation of a sharing session.
export function waylandDevices(args: Args, selected: Scope, control: boolean) {
  if (args.window !== undefined || args.steps?.some(step => step.window !== undefined || step.method === "paste")
    || args.method === "paste" || ["windows", "window", "inspect", "find", "control", "uia", "clipboard", "browser"].includes(args.action)) {
    throw new Error("Wayland does not expose window IDs, native controls, clipboard or foreground CDP input. Use screen coordinates or focusId.");
  }
  if (!selected.capture) throw new Error("Wayland sharing requires the capture feature.");
  return { pointer: control && selected.pointer, keyboard: control && selected.keyboard };
}

export async function startWayland(target: Target, pointer: boolean, keyboard: boolean, signal: AbortSignal) {
  const d = desktopResult(target, "status", await target.invoke({ action: "waylandStart", pointer, keyboard }, signal));
  if (d.portal !== "active" || !d.capture || (d.mouse && !pointer) || (d.keyboard && !keyboard)) {
    throw new Error("Unexpected Wayland portal grant");
  }
  return d;
}

function validLayout(raw: NativeDesktop, action: Probe): boolean {
  if (!Array.isArray(raw?.monitors) || !raw.monitors.every(isRect)) return false;
  if (raw.platform !== "wayland") return raw.portal === undefined && raw.monitors.length > 0;
  if (raw.listWindows || raw.uia || raw.cursor || raw.windowsSessionId) return false;
  if (raw.portal === "pending") {
    return action === "status" && !raw.monitors.length && !raw.mouse && !raw.capture && !raw.keyboard && !raw.focusAvailable;
  }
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
  const d: Desktop = { ...state, notes: [] };
  if (platform === "x11" && !d.mouse) d.notes.push("XTEST unavailable");
  if (d.portal === "pending") d.notes.push("Wayland: start to request sharing on the target desktop. No monitor selected yet.");
  else if (d.portal === "active") {
    d.notes.push("Wayland: coordinates are pixels of the shared monitor. No window IDs or system cursor. Stop via system sharing controls or /computer stop.");
    if (d.keyboard) d.notes.push("Use focus and focusId without window. Keyboard requires an unambiguous AT-SPI receiver.");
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
  if (!d.focusAvailable || !f?.focusId || (d.portal !== "active" && (!f.window?.id || !isRect(f.window)))) {
    throw new Error("No keyboard focus detected. " + d.notes.join(" "));
  }
  // Only Windows can attest an untitled panel owned by the guarded window.
  const owned = d.windowsSessionId && f.window && f.window.owner === args.window && f.window.title === "" && f.window.pid
    && (!guard || f.window.pid === guard.pid);
  if ((args.window !== undefined && args.window !== f.window?.id && !owned)
    || (args.focusId !== undefined && args.focusId !== f.focusId)) {
    throw new Error("Focus changed. Check the last action's focusWindow and focusId or run focus again. A new dialog needs its own window ID.");
  }
  return f;
}

// Dispatch and post-input focus are separate facts: a dialog may now own
// focus. An inconclusive sample cannot undo input or justify repeating it.
export function observedFocus(raw: unknown) {
  const hint = raw as { focusId?: unknown; window?: unknown; role?: unknown } | null;
  if (typeof hint?.focusId !== "string" || !hint.focusId || hint.focusId.length > 512 || /[\x00-\x1f\x7f-\x9f]/.test(hint.focusId)
    || typeof hint.window !== "string" || !/^(?:0x[0-9a-f]+|\d{1,20})$/i.test(hint.window)) return { focusStatus: "unavailable" };
  const { focusId, window: focusWindow, role } = hint;
  return { focusId, focusWindow, ...(typeof role === "string" && /^[a-zA-Z.]{1,70}$/.test(role) && { focusRole: role }) };
}
