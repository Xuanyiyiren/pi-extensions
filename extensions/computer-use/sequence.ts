import type { Args } from "./computer.ts";
import { geometry, references, travel, type Point } from "./coordinates.ts";
import type { Anchor, Desktop, DesktopWindow, ResolveElement } from "./desktop.ts";
import { chord, literal, pointerModifiers, typing } from "./keyboard.ts";
import type { Result } from "./observe.ts";

type Step = NonNullable<Args["steps"]>[number];

function timing({ durationMs, moveSteps, easing, trajectory, mode }: Step | Args) {
  if (durationMs !== undefined && (!Number.isInteger(durationMs) || durationMs < 1 || durationMs > 5000)) throw new Error("durationMs must be 1–5000");
  if (moveSteps !== undefined && (!Number.isInteger(moveSteps) || moveSteps < 1 || moveSteps > 240)) throw new Error("moveSteps must be 1–240");
  if (easing !== undefined && easing !== "linear" && easing !== "easeInOut") throw new Error("Unknown easing");
  const custom = durationMs !== undefined || moveSteps !== undefined || easing !== undefined;
  if (trajectory !== undefined && trajectory !== "straight" && trajectory !== "curve") throw new Error("Unknown trajectory");
  if ((custom || trajectory) && mode === "instant") throw new Error("Instant movement cannot use motion timing or trajectory");
  return custom;
}

// Absolute offsets avoid accumulating per-event latency. Send fractions rather
// than stale pixel positions: the bridge samples the real pointer at dispatch.
export function schedule(fractions: number[], durationMs?: number) {
  const timed = durationMs !== undefined;
  const endUs = timed ? durationMs * 1000 : Math.round(fractions.length * 1_000_000 / 60);
  const samples = fractions.map((value, i) => [
    Math.round(timed ? endUs * (i + 1) / (fractions.length + 1) : i * 1_000_000 / 60), value,
  ] as const);
  return { samples, endUs, minDistance: timed ? 0 : 8 };
}

export function pointerCommand(step: Step | Args, from: Point | undefined, to: Point | undefined, animated: boolean, anchor?: Anchor) {
  const { action, button, count, mode, delta } = step;
  if (action === "scroll" && !delta) throw new Error("Use a nonzero scroll delta");
  const custom = timing(step);
  if (!to && (mode || custom || step.trajectory)) throw new Error("Movement options require x and y");
  if (step.holdMs !== undefined && (!Number.isInteger(step.holdMs) || step.holdMs < 0 || step.holdMs > 5000)) throw new Error("holdMs must be 0–5000");
  const nativeAction = action === "doubleclick" ? "click" : action;
  const fractions = to && mode !== "instant" && (custom || animated || step.trajectory || mode === "smooth")
    ? travel(from, to, nativeAction === "click" ? "quick" : "normal", step) : undefined;
  const durationMs = custom ? step.durationMs ?? Math.round(((fractions?.length ?? 0) + 1) * 1000 / 60) : undefined;
  return {
    action: nativeAction, ...to, holdMs: step.holdMs, button: button ?? "left",
    ...(anchor && action !== "move" && { anchor }),
    motion: fractions && { ...schedule(fractions, durationMs), ...(step.trajectory && { trajectory: step.trajectory }) },
    count: action === "doubleclick" ? 2 : count ?? 1, delta, modifiers: pointerModifiers(step.modifiers),
  };
}

const movement = ["mode", "durationMs", "moveSteps", "easing", "trajectory"];
const pointFields = ["x", "y", "window", "monitor", "element", ...movement];
const fields: Record<Step["action"], string[]> = {
  drag: [...pointFields, "button", "toX", "toY", "modifiers"],
  mousedown: [...pointFields, "button", "modifiers"],
  move: pointFields,
  mouseup: ["button", "window"],
  click: [...pointFields, "button", "count", "holdMs", "modifiers"],
  doubleclick: [...pointFields, "button", "holdMs", "modifiers"],
  scroll: [...pointFields, "button", "delta", "modifiers"],
  wait: ["ms"],
  waitUntil: [], // Host barrier; never a wire step.
  key: ["key", "focusId", "window"],
  type: ["text", "focusId", "typeDelayMs", "window", "method"],
};

// Separate submissions can share a native request only if planning them
// against one snapshot is equivalent. Never infer a keyboard receiver or
// reinterpret cursor/element expressions against a neighbouring task.
export function batchStep(args: Args) {
  const { action, captureAfter, settleMs, ...rest } = args;
  if (action !== "click" && action !== "doubleclick" && action !== "move" && action !== "scroll") return;
  // Require a live window hit guard for every operation. In particular,
  // separate Wayland submissions must each recheck the portal stream.
  if (!args.window || typeof args.x !== "number" || typeof args.y !== "number" || args.element || args.modifiers ||
      Object.keys(rest).some(key => !fields[action].includes(key))) return;
  if (captureAfter && (typeof captureAfter !== "object" || captureAfter.element || captureAfter.window || captureAfter.monitor ||
      ![captureAfter.x, captureAfter.y, captureAfter.width, captureAfter.height].every(Number.isSafeInteger))) return;
  // Conservative upper bound for travel(), including its 58-sample default.
  const motion = args.mode === "instant" ? 0 : args.durationMs ?? Math.ceil((args.moveSteps ?? 58) * 1000 / 60);
  const count = action === "doubleclick" ? 2 : args.count ?? 1;
  const duration = motion + pointerTime(args.delta, args.holdMs, count);
  return { step: { action, ...rest } as Step, duration, last: captureAfter !== undefined || settleMs !== undefined };
}

function pointerTime(delta: number | undefined, holdMs: number | undefined, count: number) {
  return (delta ? Math.abs(delta) * 40 : 50) + (holdMs ?? 0) * count + (count === 2 ? 100 : 0);
}

export const sequenceBudget = 18_000;

// With multiple IDs only an explicit top-level default is unambiguous.
export function sequenceWindow(args: Args) {
  if (args.window !== undefined) return args.window;
  const ids = new Set(args.steps?.filter(s => s.action !== "waitUntil").map(s => s.window).filter(id => id !== undefined));
  if ([...ids].some(id => id.startsWith("$"))) return;
  return ids.size === 1 ? ids.values().next().value : undefined;
}

// Plan adjacent keyboard steps, not application workflows. A wait preserves
// the receiver; pointer input or a different window breaks the chain. Neither
// the public tool nor a window title can supply a document identity.
function documentPin(win: DesktopWindow, step: Step, next: Step | undefined) {
  return !!win.pid && !win.owner && (next?.action === "key" || next?.action === "type") &&
    (step.action === "type" || chord(step.key).windows.join() === chord("Ctrl+V").windows.join());
}

// Keep the PI2 error channel (including lease and disconnect errors) intact.
// The host knows which expanded steps belong to one user-visible gesture.
export class SequenceFailure extends Error {
  observation?: Result;
  constructor(message: string, readonly progress: {
    phase: "preflight" | "dispatch"; completed: number; total: number; failedStep?: number; mayHaveRun: boolean;
  }) { super(message); }
}

export function sequenceFailure(error: unknown, total: number, source?: number[]) {
  if (!(error instanceof Error)) return error;
  const match = /^Step (\d+):/.exec(error.message);
  if (!match) return error;
  const index = Number(match[1]) - 1;
  const failedStep = source ? source[index] : index + 1;
  if (!failedStep || failedStep > total) return error;
  const preflight = !source || error.message.startsWith(`${match[0]} preflight failed before any input:`);
  const phase = preflight ? "preflight" : "dispatch";
  const completed = preflight ? 0 : failedStep - 1;
  const mayHaveRun = !preflight && !error.message.includes("No text sent.");
  let message = error.message.replace(match[0], `Step ${failedStep}:`);
  if (!preflight) {
    message += ` Completed ${completed}/${total} steps before this step.`;
    if (mayHaveRun) message += " The failed step may have partially executed.";
    message += " Observe before continuing; do not replay.";
  }
  return new SequenceFailure(message, { phase, completed, total, failedStep, mayHaveRun });
}

// Validate the complete gesture before dispatching anything. Never leave a
// button held between tool calls, where the next call might not arrive.
export async function planSequence(args: Args, d: Desktop, animated: boolean, resolve?: ResolveElement) {
  try { return await buildSequence(args, d, animated, resolve); }
  catch (error) { throw sequenceFailure(error, args.steps?.length ?? 0); }
}

// Preflight later segments before any input. The cursor and a bound window's
// geometry are not known yet. No command from this pass can cross the pipe.
export async function preflightSegment(args: Args, d: Desktop, animated: boolean, resolve: ResolveElement) {
  return (await buildSequence(args, d, animated, resolve, true)).duration;
}

async function buildSequence(args: Args, d: Desktop, animated: boolean, resolve?: ResolveElement, deferred = false) {
  if (!args.steps?.length || args.steps.length > 128) throw new Error("Use 1–128 sequence steps");
  timing(args);
  for (const key of Object.keys(args)) {
    if (!["action", "steps", ...movement, "window", "monitor", "element", "captureAfter", "settleMs", "path", "verifyChange", "diffOnly", "minChangedPixels", "minChangedWidth", "minChangedHeight", "verifyRegions", "tolerance"].includes(key)) throw new Error("Unexpected sequence field: " + key);
  }
  let cursor = d.cursor;
  let held: Step["button"];
  let heldWindow: string | undefined;
  const defaultWindow = sequenceWindow(args);
  const multi = args.steps.some(s => s.window !== undefined && s.window !== defaultWindow);
  const stepGuards: (DesktopWindow | null)[] = [];
  let duration = 0;
  // Expand only after validating the user's step. Preserve its original index
  // for both preflight diagnostics and failures reported by the native helper.
  const source: number[] = [];
  const expanded = args.steps.flatMap((step, index): Step[] => {
    const { action, x, y, toX, toY, monitor, button, mode, durationMs, moveSteps, easing } = step;
    const prefix = `Step ${index + 1}: `;
    if (action === "waitUntil" || !Object.hasOwn(fields, action)) throw new Error(prefix + "Unknown native sequence action");
    const extra = Object.keys(step).find(k => k !== "action" && !fields[action].includes(k));
    if (extra) throw new Error(prefix + "Unexpected " + action + " field: " + extra);
    if (step.element && !references(step, "element")) throw new Error(prefix + "Use element with $element.* coordinates");
    source.push(index + 1);
    if (action !== "drag") return [step];
    if ([x, y, toX, toY].includes(undefined)) throw new Error(prefix + "drag needs x,y,toX,toY");
    source.push(index + 1, index + 1);
    return [
      { action: "mousedown", window: step.window, x, y, monitor, button, mode: "instant", modifiers: step.modifiers },
      { action: "move", x: toX, y: toY, monitor, mode: mode ?? "smooth", durationMs, moveSteps, easing, trajectory: step.trajectory },
      { action: "mouseup" },
    ];
  });
  const nextStep = (i: number, window: string) => {
    do { i++; } while (expanded[i]?.action === "wait");
    const step = expanded[i];
    return (step?.window ?? defaultWindow) === window ? step : undefined;
  };
  const plan = async (step: Step, index: number) => {
    try {
      const { action, x, y, mode, button, delta, ms, focusId } = step;
      if (held && !["move", "wait", "mouseup"].includes(action)) throw new Error("Release the held button with mouseup first");
      if (action === "wait") {
        if (ms === undefined || !Number.isInteger(ms) || ms < 0 || ms > 5000) throw new Error("wait needs ms between 0 and 5000");
        duration += ms;
        stepGuards.push(null);
        return { action, ms };
      }
      const window = step.window ?? (held ? heldWindow : defaultWindow);
      if (held && window !== heldWindow) throw new Error("Cannot change windows while a button is held");
      if (multi && !window) throw new Error("Specify a window for each input step or set a sequence default");
      // Both ends of a drag use the original reference. Even a reference used
      // only by the endpoint must be checked before the initial press.
      const original = args.steps![source[index] - 1];
      const unbound = deferred && !!window?.startsWith("$");
      const unboundElement = deferred && !!original.element?.startsWith("$");
      if (unbound && !unboundElement && references(original, "element")) throw new Error("Use an observed window ID for a native element");
      const anchor = action !== "mouseup" && !unboundElement && references(original, "element")
        ? await resolve?.(d, window, original.element ?? args.element) : undefined;
      const context = geometry({ ...d, cursor }, { x, y, window: unbound ? undefined : window, monitor: step.monitor ?? args.monitor }, anchor?.bounds);
      stepGuards.push(window === defaultWindow ? null : context.win ?? null);
      if (action === "key" || action === "type") {
        if (!d.keyboard || !d.focusAvailable) throw new Error("Keyboard or focus unavailable. " + d.notes.join(" "));
        const pinDocument = d.windowsSessionId && context.win
          ? documentPin(context.win, step, nextStep(index, context.win.id)) : undefined;
        if (action === "key") {
          duration += 80;
          return { action, chord: chord(step.key), focusId, pinDocument };
        }
        if (step.method !== undefined) {
          if (step.method !== "paste" || step.typeDelayMs !== undefined) throw new Error("Use method paste without typeDelayMs in a type step");
          // X11 may wait up to two seconds for the application to request data.
          duration += 2100;
          return { action: "paste", text: literal(step.text), focusId, pinDocument };
        }
        const typed = typing(step.text, step.typeDelayMs);
        // Guarded Windows input samples the receiver twice after queued input.
        // Key and paste budgets already include this settling interval.
        duration += typed.duration + (window && d.windowsSessionId ? 70 : 0);
        return { action, ...typed.input, focusId, pinDocument };
      }
      if (!d.mouse) throw new Error("Mouse control unavailable. " + d.notes.join(" "));
      if (action === "mouseup") {
        if (!held || (button && button !== held)) throw new Error("mouseup must match a preceding mousedown");
        const release = { action, button: held };
        held = undefined;
        return release;
      }
      const positioned = x !== undefined || y !== undefined || action === "move";
      if (step.monitor !== undefined && !positioned) throw new Error("Step monitor requires x and y");
      const point = positioned ? context.point(deferred ? { unbound, unboundElement } : undefined) : undefined;
      const inherit = point && mode !== "instant";
      const command = pointerCommand({
        ...step, mode: mode ?? (point && (timing(step) || step.trajectory ? "smooth" : args.mode)),
        // Never bend a drawing or drag via a free-travel default. Each held
        // segment must opt in independently, including the expanded drag.
        trajectory: step.trajectory ?? (inherit && !held ? args.trajectory : undefined),
        durationMs: step.durationMs ?? (inherit ? args.durationMs : undefined),
        moveSteps: step.moveSteps ?? (inherit ? args.moveSteps : undefined),
        easing: step.easing ?? (inherit ? args.easing : undefined),
      }, deferred ? undefined : cursor, point, animated || !!held, anchor);
      if (action === "mousedown") {
        held = command.button;
        heldWindow = window;
      }
      if (point) cursor = point;
      const unknownDistance = deferred && command.motion && !step.durationMs && !args.durationMs && !step.moveSteps && !args.moveSteps;
      duration += (unknownDistance ? (command.action === "click" ? 334 : 967) : (command.motion?.endUs ?? 0) / 1000)
        + pointerTime(delta, command.holdMs, command.count);
      return command;
    } catch (error) {
      throw new Error("Step " + source[index] + ": " + (error instanceof Error ? error.message : String(error)));
    }
  };
  const result = [];
  for (const [i, step] of expanded.entries()) result.push(await plan(step, i));
  if (held) throw new Error("End the sequence with a matching mouseup");
  // Leave time for the helper to start and release input before its 25 s timeout.
  if (duration > sequenceBudget) throw new Error("Sequence too long. Shorten waits or split it between gestures.");
  return { steps: result, source, stepGuards: multi ? stepGuards : undefined, duration };
}
