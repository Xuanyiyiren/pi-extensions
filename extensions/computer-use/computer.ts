import { setTimeout as delay } from "node:timers/promises";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import { browserQuery, browserResult, checkBrowserTarget, contentRoles, isBrowserRead, pageSize } from "./browser.ts";
import { geometry, references, type Rect, type Selection } from "./coordinates.ts";
import { capabilities, checkedFocus, decode, desktop, desktopResult, elementResolver, observedFocus, waylandWindow, type AccessState, type Desktop, type DesktopWindow } from "./desktop.ts";
import { chord, literal, textChunks } from "./keyboard.ts";
import { planSequence, pointerCommand, SequenceFailure, sequenceFailure, sequenceWindow } from "./sequence.ts";
import { gatedSequence } from "./sequence-flow.ts";
import type { Target } from "./transport.ts";
import { checkComparison, frame, observeCondition, uiaQuery, uiaSelector, verified, waitSpec, type Comparison, type Observation, type Result, type WatchRegistration } from "./observe.ts";

function choices<const T extends readonly string[]>(values: T, description: string) {
  return Type.Unsafe<T[number]>(StringEnum([...values], { description }));
}
const expression = Type.String({ maxLength: 128 });
const position = Type.Union([Type.Integer(), expression], {
  description: "Absolute screen integer or arithmetic expression, e.g. $window.x + 20",
});
const coord = Type.Optional(position);
const regionSize = Type.Union([Type.Integer({ minimum: 1 }), expression]);
const nativeElement = Type.Optional(Type.String({ pattern: "^(uia|ax|atspi):[a-f0-9]{24}$", description: "Native reference from inspect/find for $element.* coordinates. Requires its window." }));
const waitMs = Type.Optional(Type.Integer({ minimum: 0, maximum: 5000, description: "Pause in milliseconds, only for wait." }));
const captureOptions = Type.Object({
  scope: Type.Optional(choices(["monitor", "all", "region", "window"], "Capture scope, inferred from the specified fields.")),
  monitor: Type.Optional(Type.String({ minLength: 1 })), window: Type.Optional(Type.String({ minLength: 1 })), element: nativeElement,
  x: coord, y: coord, width: coord, height: coord,
}, { additionalProperties: false });
const pointer = {
  x: coord, y: coord,
  modifiers: Type.Optional(Type.Array(choices(["shift", "ctrl", "alt"], "Modifier key"), { minItems: 1, maxItems: 3, uniqueItems: true,
    description: "Hold for this click, doubleclick, scroll, drag or mousedown through mouseup only. Do not set on moves. Windows requires the indicator." })),
  mode: Type.Optional(choices(["smooth", "instant"], "Default smooth. Instant moves the real pointer immediately; only the visual arrow briefly glides. A sequence can set the default for its steps.")),
  durationMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000, description: "Movement duration in ms. Use mode instant instead for no animation." })),
  moveSteps: Type.Optional(Type.Integer({ minimum: 1, maximum: 240, description: "Number of motion samples including the destination." })),
  trajectory: Type.Optional(choices(["straight", "curve"], "Path of smooth movement. Prefer curve for ordinary travel, straight (default) for precision. Sequence defaults do not bend held strokes; set curve on a drag or held move explicitly.")),
  easing: Type.Optional(choices(["linear", "easeInOut"], "Speed profile along the path. Default easeInOut.")),
  holdMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 5000, description: "Time to hold each click before releasing, in ms." })),
  button: Type.Optional(choices(["left", "right", "middle"], "Default left. mouseup inherits the held button.")),
  count: Type.Optional(Type.Integer({ minimum: 1, maximum: 2, description: "Click count. Use 2 for double-click." })),
  delta: Type.Optional(Type.Integer({ minimum: -50, maximum: 50, description: "Scroll steps. Positive down, negative up." })),
};
const keyboard = {
  focusId: Type.Optional(Type.String({ minLength: 1, maxLength: 512, description: "Optional exact keyboard lock from focus or the latest focusId after input. Omit to follow the current field in a specified window. Do not reuse across focus changes." })),
  text: Type.Optional(Type.String({ minLength: 1, maxLength: 1024, description: "Literal text for type. LF/CRLF may send Enter and submit a form or command. Use only in a verified multiline editor. Use key for Tab." })),
  typeDelayMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000, description: "Requested spacing in ms between Unicode characters for type. Omit for native speed." })),
  key: Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: "One key or combination, e.g. Enter, Shift+Tab, Ctrl+A, Cmd+Left." })),
};
const selector = {
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
  automationId: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
  role: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
  enabled: Type.Optional(Type.Boolean()), selected: Type.Optional(Type.Boolean()),
  toggle: Type.Optional(choices(["On", "Off", "Indeterminate"], "Expected TogglePattern state.")),
};
const waitTitle = Type.Optional(Type.String({ minLength: 1, maxLength: 240, description: "Case-insensitive window title substring for watch or waitUntil." }));
const timeoutMs = Type.Optional(Type.Integer({ minimum: 50, maximum: 30000, description: "watch or waitUntil deadline, default 5000 ms." }));
const step = Type.Object({
  action: choices(["drag", "mousedown", "move", "mouseup", "click", "doubleclick", "scroll", "wait", "waitUntil", "key", "type"],
    "drag requires x,y,toX,toY. move requires x,y. mousedown, click, doubleclick and scroll may omit both for the current pointer. Pair each mousedown with mouseup. wait needs ms. waitUntil gates later input; never waitUntil during a drag."),
  window: Type.Optional(Type.String({ minLength: 1, description: "Window ID or earlier $variable. Input inherits the sequence default; waitUntil uses only its own selector. A held drag keeps its starting window." })),
  condition: Type.Optional(choices(["window", "windowGone", "foreground", "focusChanged", "controlAppeared", "controlGone", "controlState"], "waitUntil: title or window for window conditions; previous focusId for focusChanged; window and control for controls.")),
  as: Type.Optional(Type.String({ pattern: "^\\$[A-Za-z_][A-Za-z0-9_]{0,39}$", description: "On window or foreground waitUntil, bind a unique window to a fresh name, e.g. $dialog. After targeted input a title alone selects a newly visible window. Use an observed ID for an existing window." })),
  title: waitTitle, timeoutMs,
  control: Type.Optional(Type.Object(selector, { additionalProperties: false })),
  monitor: Type.Optional(Type.String({ minLength: 1, description: "Override $monitor.* for this step, including both ends of a drag." })),
  element: nativeElement, toX: coord, toY: coord,
  ...pointer, ...keyboard,
  method: Type.Optional(choices(["paste"], "Type step only: temporarily paste supplied text. Requires paste permission. Omit typeDelayMs.")),
  ms: waitMs,
}, { additionalProperties: false });
const changeThresholds = {
  minChangedPixels: Type.Optional(Type.Integer({ minimum: 1, maximum: 9000000, description: "Minimum changed pixels. Default 1." })),
  minChangedWidth: Type.Optional(Type.Integer({ minimum: 1, description: "Minimum width in pixels of the change bounds, not a continuity check." })),
  minChangedHeight: Type.Optional(Type.Integer({ minimum: 1, description: "Minimum height in pixels of the change bounds." })),
};
const pagination = {
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: pageSize.max, description: `Browser find/read page size (default ${pageSize.default}).` })),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: "Browser find/read: use nextOffset from the previous result." })),
};
const control = Type.Optional(Type.Object({ ...selector, ...pagination }, { additionalProperties: false, description: "Exact name, automationId or role. Browser: any HTML tag or ARIA role; text for snippets, link for href. Native find: max 20; Windows accepts Button or ControlType.Button. State filters are native only." }));
export const parameters = Type.Object({
  action: choices(["status", "start", "stop", "tasks", "watch", "unwatch", "windows", "focus", "screenshot", "move", "click", "doubleclick", "sequence", "scroll", "wait", "waitUntil", "type", "key", "inspect", "uia", "window", "clipboard", "find", "control", "browser"],
    "Input, sequence and waits queue immediately. Results and screenshots arrive automatically; do not follow actions with tasks. watch listens once without blocking later actions; waitUntil gates them. Reads follow earlier actions. tasks lists states or recovers a result. unwatch cancels one watch. stop interrupts everything."),
  taskId: Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: "unwatch: cancel this watch. tasks: recover a specific receipt and retained PNG. Not needed for normal delivery; do not poll." })),
  steps: Type.Optional(Type.Array(step, { minItems: 1, maxItems: 128, description: "Up to 128 steps, 18 seconds including waitUntil timeouts. Use window IDs or bound $variables; $window.x + 20 and $screen.centerY are absolute. Use drag for straight strokes; mousedown, moves and mouseup for paths." })),
  scope: Type.Optional(choices(["monitor", "all", "region", "window"], "Screenshot scope. Defaults to primary monitor, or infers region/window from fields.")),
  monitor: Type.Optional(Type.String({ minLength: 1, description: "Monitor ID from status, for capture or monitor variables." })),
  window: Type.Optional(Type.String({ minLength: 1, description: "Observed window ID. Native IDs guard pointer hits, bind $window.* and may activate keyboard targets. Wayland wl: IDs only select AT-SPI controls, waits or the already focused keyboard window." })),
  ...pointer, ...keyboard, width: coord, height: coord, ms: waitMs,
  text: Type.Optional(Type.String({ minLength: 1, maxLength: 16384, description: "Standalone type (LF may submit), clipboard write, or browser type. Never send secrets." })),
  method: Type.Optional(choices(["auto", "keyboard", "native", "paste"], "Standalone type. Auto never uses the clipboard; paste requires that feature. Native refuses keyboard fallback.")),
  verifyText: Type.Optional(Type.Boolean({ description: "Require exact target-side verification where supported. Does not return field contents." })),
  element: Type.Optional(Type.String({ pattern: "^(uia|ax|atspi|dom):[a-f0-9]{24}$", description: "uia:/ax:/atspi: from inspect/find for control actions or $element.* coordinates with the matching window. dom: for browser only; input also needs a foreground window." })),
  ...pagination,
  operation: Type.Optional(choices(["invoke", "toggle", "select", "expand", "collapse", "tabs", "find", "click", "focus", "type", "activate", "minimize", "maximize", "restore", "move", "resize", "close", "read", "write", "status", "clear", "copy", "paste"], "browser: tabs; find (tab, control, optional container element); read (tab, container element → text and links); click/focus/type (foreground window, tab, dom: element; type also needs text). control/uia: listed native operations only. window: activate/minimize/maximize/restore/move (x,y)/resize (width,height)/close. clipboard: status (formats only), read, write, clear, copy selection or paste existing contents. Copy/paste require window or focusId.")),
  captureAfter: Type.Optional(Type.Union([Type.Boolean(), captureOptions], {
    description: "Attach a PNG to the completion receipt. true uses the specified window or monitor; use an object for another area.",
  })),
  settleMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 5000, description: "Pause before capture. Default 150 ms with captureAfter, 0 for pixel waits or no capture." })),
  verifyChange: Type.Optional(Type.Boolean({ description: "For input with captureAfter, compare the same area before and after. No retry." })),
  diffOnly: Type.Optional(Type.Boolean({ description: "With verifyChange, show only the changed bounding box; no PNG if identical." })),
  ...changeThresholds,
  verifyRegions: Type.Optional(Type.Array(Type.Object({
    x: position, y: position, width: regionSize, height: regionSize, ...changeThresholds,
  }, { additionalProperties: false }), { minItems: 1, maxItems: 16, description: "With verifyChange or a changed wait. Absolute rectangles inside captureAfter. Resolve x,y,width,height expressions once before input or on the first wait sample. All must meet their thresholds." })),
  tolerance: Type.Optional(Type.Integer({ minimum: 0, maximum: 254, description: "Ignore RGB channel differences up to this value. Default 0." })),
  event: Type.Optional(choices(["windowOpened", "windowClosed", "focusChanged", "foregroundChanged", "controlAppeared", "controlGone", "controlState", "changed", "stable"],
    "watch only. Register before the action. Open/close need title or window. Controls need window and a unique name or automationId. Pixel events need captureAfter.")),
  control,
  condition: Type.Optional(choices(["window", "windowGone", "foreground", "focusChanged", "changed", "stable", "controlAppeared", "controlGone", "controlState"],
    "waitUntil only. Use title or window for window conditions, previous focusId for focusChanged, captureAfter for pixel conditions.")),
  title: waitTitle, timeoutMs,
  intervalMs: Type.Optional(Type.Integer({ minimum: 50, maximum: 5000, description: "Sampling interval for pixels or missing event sources (default 250 ms). Omit for event-driven waits without periodic reads." })),
  stableMs: Type.Optional(Type.Integer({ minimum: 50, maximum: 30000, description: "For stable, required quiet time, default 500 ms." })),
  tab: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: "Page ID from browser operation tabs. Required for all other browser operations. Not a desktop window ID." })),
  path: Type.Optional(Type.String({ minLength: 1, description: "Optional new .png file in the active workspace." })),
}, { additionalProperties: false });

export type Args = Static<typeof parameters>;
const inputActions = new Set(["move", "click", "doubleclick", "sequence", "scroll", "type", "key", "uia", "control", "window", "browser"]);
export const isInput = (args: Args) => inputActions.has(args.action) && !isBrowserRead(args);

const mapping = "Add area.x and area.y to original image pixel coordinates.";
function validatePng(png: Buffer, area: { width: number; height: number }) {
  if (png.length < 24 || !png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
    || png.readUInt32BE(16) !== area.width || png.readUInt32BE(20) !== area.height) {
    throw new Error("Capture dimensions differ from screen geometry. Run status again.");
  }
}

// A dispatch, a stable focus hint and a screenshot are not assertions about
// the application. Only explicit checks contribute to the verification result.
function receipt(result: Result, input: boolean): Result {
  if (!input) return result;
  const d = result.data as { verified?: boolean; changed?: boolean; foreground?: boolean; clipboardChanged?: boolean; waits?: { matched: boolean }[] };
  const checks = [d.verified, d.changed, d.foreground, d.clipboardChanged, d.waits?.every(w => w.matched)].filter(v => v !== undefined);
  const verification = !checks.length ? "notRequested" : checks.every(Boolean) ? "matched" : "unmatched";
  return { ...result, data: { ...d, verification } };
}

export async function perform(
  target: Target, args: Args, signal: AbortSignal,
  beforeInput?: (desktop: Desktop) => Promise<void>,
  session: { readonly lease?: string; readonly windowManagement?: boolean; readonly access?: AccessState; verifying?(dispatched?: object): void; watch?: WatchRegistration } = {},
): Promise<Result> {
  const { action } = args;
  if ("waitFor" in args || (args.event !== undefined && action !== "watch")) throw new Error("Use a separate watch with event before input");
  const wait = waitSpec(args, !!target.windowsEvents);
  if (wait && target.duplex && !target.persistent) await desktop(target, "status", signal);
  if (action === "watch") {
    const worker = target;
    target = { ...worker, invoke: (request, s) => worker.invoke({ ...request, lease: session.lease }, s, undefined, true) };
  }
  checkBrowserTarget(args);
  if (action === "sequence") {
    const window = sequenceWindow(args);
    if (window !== args.window) args = { ...args, window };
  }
  const accessible = waylandWindow(args.window);
  const resolveElement = elementResolver(target, signal, session);
  // Resolve crop and region selectors separately: a region referencing the
  // input window must not turn an absolute crop into a guarded window capture.
  function withSelectors(selection: Selection, rects = [selection]): Selection {
    const uses = (name: "window" | "monitor" | "element") => rects.some(r => references(r, name));
    const element = uses("element");
    return { ...selection,
      element: selection.element ?? (element && action !== "browser" ? args.element : undefined),
      window: selection.window ?? (element || selection.scope === "window" || uses("window") ? args.window : undefined),
      monitor: selection.monitor ?? (selection.scope === "monitor" || uses("monitor") ? args.monitor : undefined) };
  }
  const shot: Selection | undefined = args.captureAfter === true ? { window: action === "window" || accessible ? undefined : args.window, monitor: args.monitor }
    : args.captureAfter ? withSelectors(args.captureAfter) : undefined;
  const cropElement = shot && (references(shot, "element") || args.verifyRegions?.some(r => references(r, "element")));
  if (shot?.element && !cropElement) throw new Error("Use captureAfter.element with $element.* in the crop or verifyRegions");
  const pointElement = ["move", "click", "doubleclick", "scroll"].includes(action) && references({ x: args.x, y: args.y }, "element");
  const windowElement = action === "window" && references(args, "element");
  if (args.element !== undefined && !["browser", "control", "uia"].includes(action) && !pointElement && !windowElement && !cropElement &&
      !(action === "screenshot" && references(args, "element")) && !args.steps?.some(s => references(s, "element"))) {
    throw new Error("Use a native element with $element.* coordinates or a listed control operation");
  }
  if (args.typeDelayMs !== undefined && action !== "type") throw new Error("typeDelayMs requires type");
  if (args.modifiers !== undefined && !["click", "doubleclick", "scroll"].includes(action)) throw new Error("Use modifiers on a click, scroll or drag step");
  const only = (...fields: string[]) => {
    if (Object.keys(args).some(k => k !== "action" && !fields.includes(k))) {
      if (isBrowserRead(args)) throw new Error(`Unexpected browser field. For ${args.operation} use only action, ${fields.join(", ")}.`);
      throw new Error(`Unexpected ${action} field`);
    }
  };
  if (args.method !== undefined && action !== "type") throw new Error("method requires standalone type");
  if (args.verifyText !== undefined && action !== "type" && !(action === "browser" && args.operation === "type")) throw new Error("verifyText requires type");
  const port = Number(process.env.PI_COMPUTER_CDP_PORT ?? 9222);
  if (action === "browser" && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error("Invalid PI_COMPUTER_CDP_PORT");
  const clipboardKey = action === "clipboard" && (args.operation === "copy" || args.operation === "paste");
  if (action === "clipboard" && !clipboardKey) {
    only("operation", "text");
    const { operation, text } = args;
    if (operation !== "read" && operation !== "write" && operation !== "status" && operation !== "clear") throw new Error("Unknown clipboard operation");
    if (operation === "write" ? !text || text.length > 16384 || /[\0\uD800-\uDFFF]/u.test(text) : text !== undefined) throw new Error("Use plain text only for clipboard write");
    const d = await desktop(target, "status", signal);
    if (operation === "write" || operation === "clear") await beforeInput?.(d);
    signal.throwIfAborted();
    const result = decode(await target.invoke({ action, operation, text, lease: session.lease }, signal));
    if (operation === "status" && [result?.empty, result?.hasText, result?.hasImage, result?.hasFiles].every(v => typeof v === "boolean")) {
      return { data: { empty: result.empty, hasText: result.hasText, hasImage: result.hasImage, hasFiles: result.hasFiles } };
    }
    if (operation === "clear" && result?.cleared === true) return { data: { cleared: true } };
    if (operation === "read" && typeof result?.text === "string" && result.text.length <= 16384) return { data: { text: result.text } };
    if (operation === "write" && result?.written === true) return { data: { written: true, sessionOnly: result.sessionOnly === true } };
    throw new Error("Clipboard result not confirmed. Check before retrying.");
  }
  if (action === "find") {
    only("window", "control");
    if (!args.window || !args.control || !Object.keys(args.control).length || Object.values(args.control).some(v => v === undefined)) {
      throw new Error("find requires window and a nonempty control filter");
    }
  }
  // Read-only PI2 queries stay separate from desktop-gated browser input.
  if (isBrowserRead(args)) {
    if (args.operation === "tabs") {
      only("operation");
      return { data: decode(await target.invoke({ action: "tabs", port }, signal)) };
    }
    const read = args.operation === "read";
    only("operation", "tab", "element", "limit", "offset", ...(read ? [] : ["control"]));
    const control = browserQuery(args);
    const data = decode(await target.invoke({ action: "browserFind", tab: args.tab, port, control }, signal));
    return { data: browserResult(data, control, read) };
  }
  const resultFields = ["captureAfter", "settleMs", "path", "verifyChange", "diffOnly", ...Object.keys(changeThresholds), "verifyRegions", "tolerance"];
  if (clipboardKey) {
    only("operation", "window", "focusId", ...resultFields);
    if (!args.window && !args.focusId) throw new Error("Clipboard copy and paste require window or focusId");
  } else if (action === "window") {
    const move = args.operation === "move", resize = args.operation === "resize";
    only("operation", "window", "element", ...resultFields, ...(move ? ["x", "y", "monitor"] : resize ? ["width", "height", "monitor"] : []));
    if (!args.window || !["activate", "minimize", "maximize", "restore", "move", "resize", "close"].includes(args.operation ?? "")) throw new Error("Specify window ID and operation");
  } else if (action === "browser") {
    only("tab", "window", "element", "operation", ...resultFields, ...(args.operation === "type" ? ["text", "verifyText"] : []));
  } else if (action === "uia" || action === "control") {
    if (action === "uia" && (!target.windowsEvents || !args.window || !/^\d{1,20}$/.test(args.window))) throw new Error("uia requires a Windows window ID");
    if (!args.window || !args.element || !/^(uia|ax|atspi):[a-f0-9]{24}$/.test(args.element) || !["invoke", "toggle", "select", "expand", "collapse"].includes(args.operation ?? "")) {
      throw new Error("Use an element and supported operation from inspect");
    }
    only("window", "element", "operation", ...resultFields);
  } else if (args.operation !== undefined) throw new Error("operation requires window, clipboard, control or browser");
  const input = isInput(args) || clipboardKey;
  const gated = action === "sequence" && args.steps?.some(s => s.action === "waitUntil");
  const wayland = session.access?.sharing === "wayland-portal";
  if (wait?.window && wayland !== waylandWindow(wait.window)) throw new Error("Wait window belongs to a different backend");
  const comparison: Comparison = { ...args, verifyRegions: undefined };
  async function planCapture(d: Desktop, selection: Selection, poll: AbortSignal) {
    if (d.portal === "pending") throw new Error("Wayland portal stopped: no active sharing session");
    if (!d.capture) throw new Error("Capture unavailable. " + d.notes.join(" "));
    const anchor = references(selection, "element") ? await resolveElement(d, selection.window, selection.element, poll) : undefined;
    const { capture, win } = geometry(d, selection, anchor?.bounds);
    const area = capture();
    // Pin regions at input preflight or on the first waitUntil sample.
    const regions = args.verifyRegions;
    if (regions !== undefined && !comparison.verifyRegions) {
      if (!Array.isArray(regions) || !regions.length || regions.length > 16) throw new Error("Use 1–16 verifyRegions");
      const scope = withSelectors(selection, regions);
      const ref = regions.some(r => references(r, "element")) ? await resolveElement(d, scope.window, scope.element, poll) : undefined;
      const { dimension } = geometry(d, scope, ref?.bounds);
      comparison.verifyRegions = regions.map((region, i) => {
        const value = (key: keyof Rect) => dimension(region?.[key], `verifyRegions[${i}].${key}`);
        return { ...region, x: value("x"), y: value("y"), width: value("width"), height: value("height") };
      });
    }
    return { area, win };
  }
  async function screenshot(d: Desktop, selection: Selection, poll: AbortSignal) {
    const { area, win } = await planCapture(d, selection, poll);
    const png = await target.invoke({ action: "screenshot", ...area, ...(win && { guard: win }), lease: session.lease }, poll);
    validatePng(png, area);
    return { data: { area, cursor: d.cursor, systemCursor: d.cursor, mapping }, png };
  }
  // A wait queries the same provider as find. Keep the native window identity
  // and coverage flags until the host has interpreted the result.
  async function inspect(window?: string, selector?: Args["control"], poll = signal) {
    const wl = waylandWindow(window);
    const d = await desktop(target, wl ? "status" : "windows", poll, session.lease);
    if (wl && (!d.portal || !d.listWindows || !d.controls)) throw new Error("Wayland AT-SPI controls unavailable");
    if (!d.uia && !d.controls) throw new Error("Accessibility inspection unavailable on this desktop");
    const win = wl ? undefined : geometry(d, { window }).win;
    if (!win && !wl) throw new Error("Select a visible window ID from windows");
    const guard = wl ? { accessibleWindow: window } : { guard: win };
    const uia = d.controls === "uia" || d.uia;
    const control = selector && uia ? uiaSelector(selector) : selector;
    const query = control && uia ? uiaQuery(control) : control;
    const data = decode(await target.invoke({ action: "inspect", ...guard, control: query, lease: session.lease }, poll));
    if (control && !Array.isArray(data?.elements)) throw new Error("Invalid control search result");
    return { data, window: win, control, uia };
  }
  const observe: Observation = {
    activeFromWindows: wayland || !!target.windowsEvents,
    get persistent() { return target.persistent; },
    capture: async (poll = signal) => screenshot(await desktop(target, shot!.window ? "windows" : "status", poll), shot!, poll),
    probe: (kind, poll = signal) => desktop(target, kind, poll, session.lease),
    find: inspect,
  };
  if (wait) {
    session.verifying?.();
    return observeCondition(target, comparison, wait, signal, observe, session.lease, args.event, session.watch);
  }
  if ([args.condition, args.timeoutMs, args.intervalMs, args.stableMs, args.title, action === "find" ? undefined : args.control].some(v => v !== undefined)) {
    throw new Error("Condition options require waitUntil");
  }
  if (args.verifyChange && (!input || !shot)) throw new Error("verifyChange requires input and captureAfter");
  if (args.diffOnly && !args.verifyChange) throw new Error("diffOnly requires verifyChange");
  if (!args.verifyChange && (args.verifyRegions !== undefined || args.minChangedPixels !== undefined ||
      args.minChangedWidth !== undefined || args.minChangedHeight !== undefined || args.tolerance !== undefined)) {
    throw new Error("Comparison options require verifyChange or a visual wait");
  }
  if (args.diffOnly && args.path) throw new Error("diffOnly cannot guarantee a PNG; omit path");
  const canCapture = input || action === "wait";
  if ((args.captureAfter !== undefined || args.settleMs !== undefined) && !canCapture) throw new Error("Use captureAfter and settleMs only with input or wait");
  if (args.path && ((action !== "screenshot" && !args.captureAfter) || !/\.png$/i.test(args.path))) throw new Error("Use path only for PNG screenshots");
  if (args.ms !== undefined && action !== "wait") throw new Error("Use ms only for wait");
  if (args.settleMs !== undefined && (!Number.isInteger(args.settleMs) || args.settleMs < 0 || args.settleMs > 5000)) throw new Error("Invalid settleMs");
  if (args.holdMs !== undefined && action !== "click" && action !== "doubleclick") throw new Error("Use holdMs only for clicks");
  if ((args.durationMs !== undefined || args.moveSteps !== undefined || args.easing !== undefined || args.trajectory !== undefined) &&
      !["move", "click", "doubleclick", "scroll", "sequence"].includes(action)) throw new Error("Motion options require a pointer action");
  let baseline: ReturnType<typeof frame> | undefined;
  // Validate the requested crop before sending any input, then resample geometry
  // after the action (the target may have moved or changed its title).
  const settleMs = args.settleMs ?? (shot && action !== "wait" ? 150 : 0);
  let afterRegion: { x: number; y: number; width: number; height: number; settleMs: number; monitors: object[] } | undefined;
  let inlinePng: Buffer | undefined;
  let inputDesktop: Desktop;
  async function checkObservation(d: Desktop) {
    inputDesktop = d;
    if (args.verifyText && action === "type" && d.platform === "darwin") throw new Error("Exact AX verification is unavailable. No text sent.");
    if (!shot) return;
    const windows = d.windows ?? (d.focused?.window ? [d.focused.window] : []);
    const { area } = await planCapture({ ...d, windows }, shot, signal);
    if (args.verifyChange) checkComparison(area, comparison);
    // Dynamic expressions, window crops and monitor selections must resolve
    // against a fresh post-action desktop. Only fold literal regions into input.
    if (target.inlineRegion && !shot.window && !shot.monitor && settleMs <= 1000
      && [shot.x, shot.y, shot.width, shot.height].every(Number.isSafeInteger)) {
      const monitors = d.monitors.map(({ x, y, width, height }) => ({ x, y, width, height }));
      afterRegion = { ...area, settleMs, monitors };
    }
  }
  async function sendInput(command: { action: string; [key: string]: unknown }) {
    if (args.verifyChange) baseline = frame(await observe.capture(), comparison);
    signal.throwIfAborted();
    const raw = await target.invoke({ ...command, afterRegion, lease: session.lease }, signal);
    signal.throwIfAborted();
    if (!afterRegion) return decode(raw);
    try {
      const split = raw.indexOf(10);
      if (split < 1 || split > 16384) throw new Error("Invalid capture metadata");
      inlinePng = raw.subarray(split + 1);
      validatePng(inlinePng, afterRegion);
      const result = decode(raw.subarray(0, split));
      if (!Number.isSafeInteger(result?.cursor?.x) || !Number.isSafeInteger(result?.cursor?.y)) throw new Error("Invalid capture cursor");
      return result;
    } catch (error) {
      throw new Error(`Input was dispatched but capture is invalid. Observe before retrying: ${error instanceof Error ? error.message : error}`);
    }
  }
  async function finish(data: object, reply?: { focusAfter?: unknown; foregroundWindow?: unknown }, inputFocusId?: string): Promise<Result> {
    if (shot || settleMs) session.verifying?.(input ? data : undefined);
    if (inputFocusId) data = { ...data, inputFocusId };
    if (!inlinePng && settleMs) await delay(settleMs, undefined, { signal });
    if (reply?.focusAfter !== undefined || (gated && !reply)) {
      let hint = observedFocus(reply?.focusAfter, inputDesktop, inputFocusId);
      // After a transition the field can be momentarily unavailable. Reconcile
      // once, not by polling, and distinguish a single read from a settled pin.
      if (hint.focusStatus === "unavailable" && inputDesktop.focusAvailable &&
          ((gated && !reply) || (reply?.focusAfter === null && inputDesktop.windowsSessionId && (shot || settleMs)))) {
        const focused = await observe.probe("focus").then(d => checkedFocus(d, {})).catch(() => undefined);
        signal.throwIfAborted();
        if (focused && !(inputDesktop.windowsSessionId && inputDesktop.uia && !focused.element)) {
          hint = observedFocus({ ...focused, window: focused.window?.id, role: focused.element?.role }, inputDesktop, inputFocusId);
          if (hint.focusId) hint.focusStatus = "observed";
        }
      }
      if (hint.focusStatus === "unavailable" && inputDesktop.windowsSessionId && typeof reply?.foregroundWindow === "string" && /^\d{1,20}$/.test(reply.foregroundWindow)) {
        data = { ...data, foregroundWindow: reply.foregroundWindow };
      }
      data = { ...data, ...hint };
      if (action === "window" && args.operation === "activate" && !target.windowsEvents && hint.focusWindow) {
        data = { ...data, foreground: hint.focusWindow === args.window };
      }
    }
    if (!shot) return receipt({ data }, input);
    try {
      let result: Result;
      if (inlinePng && afterRegion) {
        const { x, y, width, height } = afterRegion;
        result = { data: { ...data, area: { x, y, width, height }, mapping }, png: inlinePng };
      } else {
        const capture = await observe.capture();
        result = { data: { ...data, ...capture.data }, png: capture.png };
      }
      return receipt(args.verifyChange && baseline ? verified(baseline, result, comparison) : result, input);
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(`Action completed but capture failed. Observe before retrying: ${error instanceof Error ? error.message : error}`);
    }
  }
  if (args.count !== undefined && action !== "click") throw new Error("Use count only for click");
  if (args.steps !== undefined && action !== "sequence") throw new Error("Use steps only for sequence");
  if (args.mode !== undefined && !["move", "click", "doubleclick", "scroll", "sequence"].includes(action)) {
    throw new Error("Use mode for movement or a sequence");
  }
  const keyboard = action === "type" || action === "key" || clipboardKey;
  if ((args.key !== undefined && action !== "key") || (args.text !== undefined && action !== "type" && action !== "browser")
    || (args.focusId !== undefined && !keyboard)) throw new Error("Use text for type, key for a shortcut and focusId only for keyboard input");
  if (action === "wait") {
    if (args.ms === undefined || !Number.isInteger(args.ms) || args.ms < 0 || args.ms > 5000) throw new Error("wait needs ms between 0 and 5000");
    await delay(args.ms, undefined, { signal });
    return finish({ waitedMs: args.ms });
  }
  if (action === "focus" || keyboard) {
    const text = action === "type" ? literal(args.text, 16384) : undefined;
    const method = args.method ?? "auto";
    if (!["auto", "native", "keyboard", "paste"].includes(method) || ((method === "native" || method === "paste") && args.typeDelayMs)) throw new Error("Invalid type method or incompatible delay");
    const key = action === "key" ? chord(args.key) : undefined;
    const requireNative = method === "native" || args.verifyText;
    if (requireNative && (args.typeDelayMs || method === "keyboard" || method === "paste")) throw new Error("Native insertion or verification is unavailable for this request");
    const preferNative = method === "auto" && text && text.length > 1024 && !args.typeDelayMs;
    const planKeys = (value: string) => {
      const chunks = textChunks(value, args.typeDelayMs);
      if (chunks.length > 1 && args.verifyChange) throw new Error("Multi-part input cannot use verifyChange; use native or paste instead");
      return chunks.map(part => ({ action, ...part, ...(method === "keyboard" && { keyboardOnly: true }) }));
    };
    const keys = text && method !== "paste" && !requireNative && !preferNative ? planKeys(text) : undefined;
    // Only explicit keyboard requests may change foreground. Observe the
    // exact receiver once, then pin all parts to it; never reactivate on drift.
    let guard: DesktopWindow | undefined;
    let d: Desktop;
    if (keyboard && args.window !== undefined && !accessible) {
      const list = await desktop(target, "windows", signal);
      guard = geometry(list, { window: args.window }).win!;
      if (!list.keyboard || !list.focusAvailable) throw new Error("Keyboard or focus unavailable. " + list.notes.join(" "));
      if (requireNative && !list.nativeText) throw new Error("Native insertion or verification is unavailable for this request");
      await checkObservation(list);
      await beforeInput?.(list);
      signal.throwIfAborted();
      d = desktopResult(target, "focus", await target.invoke({ action: "prepareKeyboard", guard,
        lease: session.lease, autoActivate: session.windowManagement === true }, signal));
    } else {
      d = await desktop(target, "focus", signal);
    }
    const f = checkedFocus(d, args, guard);
    if (action === "focus") return { data: f };
    if (!d.keyboard) throw new Error("Keyboard input unavailable. " + d.notes.join(" "));
    if ((action === "type" || clipboardKey) && f.element?.password) throw new Error("Cannot type into a protected field or copy from it");
    if (action === "type" && f.textInput === false) {
      throw new Error("No verified writable text field. No text sent. Focus a non-password editor and check the selection before typing.");
    }
    if (d.portal && method === "paste") throw new Error("Clipboard paste is unavailable on Wayland");
    if (clipboardKey) {
      if (d.portal || !f.window) throw new Error("Clipboard operations are unavailable on Wayland");
      if (!guard) {
        await checkObservation(shot?.window && shot.window !== f.window.id ? await desktop(target, "windows", signal) : d);
        await beforeInput?.(d);
      }
      signal.throwIfAborted();
      const operation = args.operation;
      const result = await sendInput({ action, operation: operation === "copy" ? "copy" : "pasteCurrent", focusId: f.focusId });
      if (result?.sent !== true) throw new Error("Clipboard shortcut not confirmed. Observe before retrying.");
      return finish({ sent: true, operation, window: f.window.id,
        ...(operation === "copy" && { clipboardChanged: result.clipboardChanged === true }) }, result, f.focusId);
    }
    const direct = requireNative || (f.nativeInsert === true && (preferNative ||
      (d.portal === "active" && text && method === "auto" && !args.typeDelayMs)));
    if (requireNative && d.portal && !f.nativeInsert) {
      throw new Error("Wayland native insertion needs a writable AT-SPI field and a collapsed selection. No text sent.");
    }
    if (requireNative && d.windowsSessionId && f.nativeInsert === false) {
      throw new Error("Windows native insertion and verifyText require a supported multiline editor. No text sent. For single-line fields use auto without verifyText and inspect the result.");
    }
    if (direct && !d.nativeText) throw new Error("Native insertion or verification is unavailable for this request");
    const parts = !text ? [{ action, chord: key }] : method === "paste" ? [{ action: "clipboard", operation: "paste", text }]
      : direct ? [{ action: "insert", text, verifyText: args.verifyText }] : keys ?? planKeys(text);
    if (!guard) {
      await checkObservation(shot?.window && shot.window !== f.window?.id ? await desktop(target, "windows", signal) : d);
      await beforeInput?.(d);
    }
    let result;
    for (const [i, part] of parts.entries()) {
      signal.throwIfAborted();
      // Preparation and dispatch are separate requests. Verify the original
      // window again on the first Windows keyboard packet, without activating.
      // Earlier chunks can legitimately change the title; keep the field pin.
      const checkFrame = !i && d.windowsSessionId && guard && (part.action === "type" || part.action === "key");
      const command = { ...part, focusId: f.focusId, ...(checkFrame && { guard }) };
      try {
        result = i + 1 === parts.length ? await sendInput(command) : decode(await target.invoke({ ...command, lease: session.lease }, signal));
        if (result?.sent !== true || (args.verifyText && result.verified !== true)) throw new Error("Keyboard input was not confirmed. Check focus before retrying.");
      } catch (error) {
        if (!i) throw error;
        throw new Error(`Part ${i + 1} failed after partial input. Observe before retrying: ${error instanceof Error ? error.message : error}`);
      }
    }
    return finish({ sent: true, window: f.window?.id,
      ...(parts.length > 1 && { parts: parts.length }), ...(args.verifyText && { verified: true }),
      ...(action === "type" && ["replaceSelection", "insertText", "sendInput", "keyboard", "paste"].includes(result.typeMethod) && { typeMethod: result.typeMethod }),
      ...(inlinePng && { cursor: result.cursor, systemCursor: result.cursor }) }, result, f.focusId);
  }
  if (action === "inspect" || action === "find") {
    const { data, control } = await inspect(args.window, args.control);
    if (action === "inspect") return { data };
    const entries = Object.entries(control!);
    const matches = data.elements.filter((item: Record<string, unknown>) => entries.every(([k, v]) => item[k] === v));
    const resultsLimited = !!data.resultsLimited || matches.length > 20;
    const virtualizationPossible = data.virtualizationPossible === true;
    const scanIncomplete = (data.scanIncomplete ?? !!data.truncated) || (virtualizationPossible && !matches.length);
    return { data: { elements: matches.slice(0, 20), truncated: resultsLimited || scanIncomplete, resultsLimited, scanIncomplete,
      ...(virtualizationPossible && { virtualizationPossible }) } };
  }
  const hasTargets = args.window !== undefined || args.steps?.some(s => s.window !== undefined || s.as !== undefined);
  const controlTarget = accessible && action === "control";
  // The worker resolves wl: directly, without collecting unrelated titles or
  // inventing window geometry. A native guard still requires a window probe.
  const d = await desktop(target, action === "windows" || (hasTargets && !controlTarget) || shot?.window ? "windows" : "status", signal);
  if (d.portal === "pending") {
    if (action === "status") return { data: { ...d, capabilities: capabilities(d, target, session.access) } };
    throw new Error("Wayland portal stopped: no active sharing session");
  }
  if (action === "screenshot") return screenshot(d, args, signal);
  d.systemCursor = d.cursor;
  const canRestore = action === "window" && (args.operation === "restore" || args.operation === "activate");
  if (controlTarget && (!d.portal || !d.listWindows || !d.controls)) throw new Error("Wayland AT-SPI controls unavailable");
  const anchor = pointElement || windowElement ? await resolveElement(d, args.window, args.element) : undefined;
  const { screen, win, point, dimension } = geometry(canRestore ? { ...d, windows: [...(d.windows ?? []), ...(d.minimized ?? [])] } : d,
    controlTarget ? { ...args, window: undefined } : args, anchor?.bounds);
  if (action === "status") return { data: { ...d, screen, capabilities: capabilities(d, target, session.access) } };
  if (action === "windows") return { data: { ...d, screen } };
  const guard = controlTarget ? { accessibleWindow: args.window } : win ? { guard: win } : {};
  if (action === "window" || action === "browser") {
    if (!win) throw new Error("Select a window first");
    const { operation, tab, element } = args;
    let fields = {};
    if (action === "browser") fields = { port, tab, element, contentRoles, ...(operation === "type" && { text: literal(args.text, 16384), verifyText: args.verifyText }) };
    if (operation === "move") fields = point();
    if (operation === "resize") {
      const width = dimension(args.width, "width"), height = dimension(args.height, "height");
      if (width < 1 || height < 1 || width > 32767 || height > 32767) throw new Error("Invalid window size");
      fields = { width, height };
    }
    await checkObservation(d);
    await beforeInput?.(d);
    signal.throwIfAborted();
    const result = await sendInput({ action, ...guard, operation, ...fields });
    if (target.windowsEvents && action === "window" && operation === "activate") {
      if (result?.foreground !== true || typeof result.sent !== "boolean") throw new Error("Foreground not confirmed. Check focus and windows before continuing.");
      return finish({ sent: result.sent, foreground: true, window: win.id, operation }, result);
    }
    if (result?.sent !== true || (args.verifyText && result.verified !== true)) throw new Error("Operation not confirmed. Observe before retrying.");
    return finish({ sent: true, window: win.id, operation, ...(args.verifyText && { verified: true }) }, result);
  }
  if (action === "uia" || action === "control") {
    if (controlTarget && !capabilities(d, target, session.access).controlInput) throw new Error("Wayland control actions require a pointer grant.");
    if ((!win && !controlTarget) || !(d.uia && d.uiaActions || d.controls && d.controls !== "uia")) throw new Error("UI Automation input unavailable. Inspect a visible window first.");
    if (!args.element?.startsWith(`${d.controls ?? "uia"}:`)) throw new Error("Wrong element provider. Inspect again.");
    await checkObservation(d);
    await beforeInput?.(d);
    signal.throwIfAborted();
    const { element, operation } = args;
    const result = await sendInput({ action: "uia", ...guard, element, operation });
    if (result?.sent !== true) throw new Error("UIA operation not confirmed. Inspect before retrying.");
    return finish({ sent: true, window: args.window, element, operation }, result);
  }
  if (!isInput(args)) throw new Error("Unknown computer action");
  await checkObservation(d);
  const monitors = d.monitors.map(({ x, y, width, height }) => ({ x, y, width, height }));
  if (gated) {
    // One public ticket, one verification baseline, one optional final capture.
    // Only a contiguous input segment is a single native transaction.
    afterRegion = undefined;
    try {
      const { data, reply } = await gatedSequence(args, d, target, signal, observe, session, !!beforeInput, resolveElement, async () => {
        await beforeInput?.(d);
        if (args.verifyChange) baseline = frame(await observe.capture(), comparison);
      });
      return finish(data, reply);
    } catch (error) {
      if (error instanceof SequenceFailure && error.progress.phase === "dispatch" && shot && !args.diffOnly && !signal.aborted &&
          !/stopped|revoked|cancelled|disconnect|lease|unavailable:/i.test(error.message)) {
        // Only the requested area, never a full-screen fallback. A failed
        // capture must not replace the original step or imply verification.
        const capture = await observe.capture().catch(() => undefined);
        if (capture) error.observation = { ...capture, data: { ...error.observation?.data, ...capture.data } };
      }
      throw error;
    }
  }
  const plan = action === "sequence" ? await planSequence(args, d, !!beforeInput, resolveElement) : undefined;
  const steps = plan?.steps;
  if (!steps && !d.mouse) throw new Error("Mouse control unavailable. " + d.notes.join(" "));
  const start = steps ? undefined : point();
  const command = plan ? { action, steps, stepGuards: plan.stepGuards,
    autoActivate: !!hasTargets && session.windowManagement === true && plan.steps.some(s => s.action === "key" || s.action === "type" || s.action === "paste") }
    : pointerCommand(args, d.cursor, start, !!beforeInput, anchor);
  await beforeInput?.(d);
  signal.throwIfAborted();
  const result = await sendInput({ ...command, ...guard, monitors }).catch(error => {
    throw plan ? sequenceFailure(error, args.steps!.length, plan.source) : error;
  });
  if (steps && result?.completed !== steps.length) throw new Error("Sequence incomplete. Observe the desktop before retrying.");
  if (d.portal === "active") {
    if (result?.sent !== true) throw new Error("Wayland input not confirmed. Observe before retrying.");
    return finish({ sent: true, ...(steps ? { completed: args.steps!.length } : { requestedPoint: start }) }, result);
  }
  if (result?.sent === false || !Number.isSafeInteger(result?.cursor?.x) || !Number.isSafeInteger(result?.cursor?.y)) throw new Error("Cannot verify system cursor position");
  return finish({ sent: true, ...start, ...(steps && { completed: args.steps!.length }), cursor: result.cursor, systemCursor: result.cursor }, result);
}
