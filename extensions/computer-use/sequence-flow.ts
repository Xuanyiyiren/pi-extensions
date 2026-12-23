// Conditional sequences stay in the original FIFO job. Only complete, balanced
// gestures cross the native boundary; conditions reuse the normal event sources.
import type { Args } from "./computer.ts";
import { isRect, type Rect } from "./coordinates.ts";
import { capabilities, decode, elementResolver, sameWindow, waylandWindow, type AccessState, type Desktop, type DesktopWindow, type ResolveElement, type WindowInfo } from "./desktop.ts";
import { matches, observeCondition, validWindow, waitSpec, type EventWait, type Observation } from "./observe.ts";
import { planSequence, preflightSegment, sequenceBudget, SequenceFailure, sequenceWindow } from "./sequence.ts";
import type { Target } from "./transport.ts";

type Step = NonNullable<Args["steps"]>[number];
type Part = { offset: number; gate: EventWait; as?: string } | { offset: number; steps: Step[] };
const reserved = new Set(["$screen", "$monitor", "$window", "$element", "$cursor"]);
const variable = /^\$[A-Za-z_][A-Za-z0-9_]{0,39}$/;

function failure(error: unknown, total: number, offset: number, running: boolean, source?: number[]) {
  const text = error instanceof Error ? error.message : String(error);
  const match = /^Step (\d+): (.*)$/s.exec(text);
  const index = match ? Number(match[1]) : 1;
  const unknown = source && (!match || !source[index - 1]);
  const step = offset + (source?.[index - 1] ?? (source ? 1 : index));
  const preflight = !running || text.includes("preflight failed before any input:");
  // With a lost reply we know the earlier segments completed, not how far
  // this one got. Never attribute an expanded drag to three public steps.
  const completed = !running ? 0 : !source || preflight ? offset : step - 1;
  const mayHaveRun = !!source && !preflight && !text.includes("No text sent.");
  const reason = match?.[2] ?? text;
  const detail = running && offset ? reason.replace("preflight failed before any input:", "segment preflight failed:") : reason;
  const progress = running ? ` Completed ${completed}/${total} steps.${mayHaveRun ? " Input may be partial." : ""} Observe before continuing; do not replay.` : "";
  const label = unknown ? `Steps ${offset + 1}–${offset + source.at(-1)!} unconfirmed` : `Step ${step}`;
  return new SequenceFailure(`${label}: ${detail}${progress}`, {
    phase: running ? "dispatch" : "preflight", completed, total, ...(!unknown && { failedStep: step }), mayHaveRun,
  });
}

function native(w?: WindowInfo): w is DesktopWindow {
  return !!w && !("provider" in w) && !waylandWindow(w.id) && validWindow(w.id, false) && isRect(w);
}

function incomplete(d: Desktop) {
  return !d.windows || (d.windowsTruncated ?? d.windows.length + (d.minimized?.length ?? 0) >= 150);
}

function sameDesktop(a: Desktop, b: Desktop) {
  return a.platform === b.platform && a.windowsSessionId === b.windowsSessionId && a.portal === b.portal &&
    a.monitors.length === b.monitors.length && a.monitors.every(m => b.monitors.some(n =>
      m.id === n.id && m.primary === n.primary && m.x === n.x && m.y === n.y && m.width === n.width && m.height === n.height));
}

// The event and the fresh list use the same candidate set. Geometry belongs
// to the latest observation, not to the identity of an animating window.
function binding(spec: EventWait, event: WindowInfo | undefined, current: Desktop, origin?: DesktopWindow) {
  if (!current.windows || incomplete(current)) throw new Error("Cannot bind from an incomplete window list");
  const candidates = current.windows.filter(w => matches(w, spec));
  if (candidates.length > 1) throw new Error("Ambiguous window selector; use a unique title or observed ID");
  const w = candidates[0];
  if (!native(w) || !native(event) || !sameWindow(w, event)) throw new Error("Matched window changed before binding");
  if (!spec.window && origin && ((w.owner && w.owner !== origin.id) || (origin.pid && w.pid !== origin.pid))) {
    throw new Error("New window belongs to a different owner or process; inspect it first");
  }
  return w;
}

function gateSpec(step: Step, windows: boolean, declared: Set<string>, controlWindows: Map<string, string>) {
  const { as, ...query } = step;
  if (step.condition === "windowGone" && step.window && step.title) throw new Error("Wait for a window ID to close without a title");
  const gate = waitSpec({ ...query, action: "waitUntil" }, windows, declared)!;
  if (as !== undefined) {
    if (!variable.test(as) || reserved.has(as) || declared.has(as) || controlWindows.has(as)) throw new Error("Use a new, non-reserved $variable");
    if (gate.condition === "window" || gate.condition === "foreground") declared.add(as);
    else if (gate.condition === "controlAppeared" || gate.condition === "controlState") {
      controlWindows.set(as, gate.window!);
      gate.bindControl = true;
    } else throw new Error("Only window, foreground, controlAppeared or controlState can bind a variable");
  }
  return gate;
}

export async function gatedSequence(args: Args, initial: Desktop, target: Target, signal: AbortSignal,
  observe: Observation, session: { readonly lease?: string; readonly windowManagement?: boolean; readonly access?: AccessState },
  animated: boolean, resolve: ResolveElement, begin: () => Promise<void>) {
  const steps = args.steps!, total = steps.length;
  if (!total || total > 128) throw new Error("Use 1–128 sequence steps");
  const caps = capabilities(initial, target, session.access);
  const declared = new Set<string>();
  const controlWindows = new Map<string, string>();
  const closedNames = new Set<string>();
  const parts: Part[] = [];
  const targeted = args.window !== undefined || steps.some(s => s.as || (s.action !== "waitUntil" && s.window !== undefined));
  const needsWindows = targeted || steps.some(s => s.window);
  let held = false, heldWindow: string | undefined, duration = 0;
  for (const [offset, step] of steps.entries()) {
    try {
      if (step.window?.startsWith("$") && !declared.has(step.window)) throw new Error("Unknown or forward window variable");
      if (step.window && closedNames.has(step.window)) throw new Error("Cannot reuse a closed window binding; bind it under a fresh name");
      if (step.action === "waitUntil") {
        if (held) throw new Error("Release the held button before waitUntil");
        const gate = gateSpec(step, !!target.windowsEvents, declared, controlWindows);
        if (!step.condition || !caps.waitUntil.includes(step.condition)) throw new Error("Wait condition unavailable on this desktop");
        if (step.window && !step.window.startsWith("$") && !!initial.portal !== waylandWindow(step.window)) throw new Error("Wait window belongs to a different backend");
        if (step.as && initial.portal) throw new Error("Wayland windows cannot guard sequence input");
        if (gate.condition === "windowGone" && gate.window) {
          if (gate.window.startsWith("$")) closedNames.add(gate.window);
          for (const [name, window] of controlWindows) if (window === gate.window) closedNames.add(name);
        }
        duration += gate.timeoutMs;
        parts.push({ offset, gate, as: step.as });
      } else {
        if (targeted && !held && step.action !== "wait" && !step.window && !args.window) throw new Error("Specify a window for each input step or set a sequence default");
        const window = step.window ?? (held ? heldWindow : args.window);
        if (step.element?.startsWith("$")) {
          if (!controlWindows.has(step.element)) throw new Error("Unknown or forward control variable");
          if (closedNames.has(step.element)) throw new Error("Cannot reuse a closed control binding");
          if (controlWindows.get(step.element) !== window) throw new Error("Use the same window as the control binding");
        }
        const last = parts.at(-1);
        if (last && "steps" in last) last.steps.push(step);
        else parts.push({ offset, steps: [step] });
        if (step.action === "mousedown") { held = true; heldWindow = window; }
        if (step.action === "mouseup") held = false;
      }
    } catch (error) { throw failure(error, total, offset, false); }
  }
  if (!steps.some(s => s.action !== "waitUntil" && s.action !== "wait")) throw new Error("Use standalone waitUntil without input");
  const segment = (group: Step[]): Args => ({ ...args, steps: group,
    window: group.some(s => s.action !== "wait" && !s.window) ? args.window : undefined });
  let first: Awaited<ReturnType<typeof planSequence>> | undefined;
  for (const part of parts) {
    if (!("steps" in part)) continue;
    try {
      const request = segment(part.steps);
      if (!part.offset) {
        first = await planSequence(request, initial, animated, resolve);
        duration += first.duration;
      } else duration += await preflightSegment(request, initial, animated, resolve);
    } catch (error) { throw failure(error, total, part.offset, false); }
  }
  if (duration > sequenceBudget) throw new Error("Sequence too long. Include waitUntil timeouts in the 18 second budget.");

  const bindings: Record<string, string> = {}; // Receipt history, including expired names.
  const expired = new Set<string>();
  const controls = new Map<string, { window: string; item: Record<string, unknown> }>();
  const frames = new Map(initial.windows?.filter(native).map(w => [w.id, w]));
  const monitors = initial.monitors.map(({ x, y, width, height }) => ({ x, y, width, height }));
  const waits: { step: number; condition: EventWait["condition"]; waitedMs: number; window?: string; matched: boolean }[] = [];
  let current = initial, beforeInput = initial, previousWindow: string | undefined, origin: DesktopWindow | undefined;
  let reply: { focusAfter?: unknown } | undefined;
  const resolveId = (name: string) => {
    if (!name.startsWith("$")) return name;
    if (!bindings[name] || expired.has(name)) throw new Error("Window binding is closed or unbound");
    return bindings[name];
  };
  function checkFrame(id: string) {
    const old = frames.get(id), live = current.windows?.find(w => w.id === id);
    if (!old || !native(live) || !sameWindow(old, live)) throw new Error("Window changed. Observe again.");
    return live;
  }
  await begin();
  for (const part of parts) {
    let source: number[] | undefined;
    try {
      signal.throwIfAborted();
      if ("gate" in part) {
        const { gate, as } = part;
        const spec = { ...gate };
        if (gate.window) spec.window = resolveId(gate.window);
        else if (as && origin) {
          if (!beforeInput.windows || incomplete(beforeInput)) throw new Error("Incomplete window baseline");
          spec.excludeIds = [...beforeInput.windows, ...(beforeInput.minimized ?? [])].map(w => w.id);
        }
        const { data } = await observeCondition(target, {}, spec, signal, observe, session.lease);
        const result = data as { matched: boolean; window?: WindowInfo; control?: Record<string, unknown> & { bounds?: Rect }; waitedMs: number };
        const check = { step: part.offset + 1, condition: spec.condition, waitedMs: result.waitedMs,
          window: result.window?.id ?? spec.window, matched: false };
        waits.push(check);
        if (!result.matched) throw new Error(`Timed out waiting for ${spec.condition}`);
        current = await observe.probe(needsWindows ? "windows" : "status", signal);
        signal.throwIfAborted();
        if (!sameDesktop(initial, current)) throw new Error("Desktop or monitor layout changed");
        if (spec.condition === "windowGone" && spec.window) {
          if (current.windows?.some(w => w.id === spec.window)) throw new Error("Window returned after closing");
          // Hiding a window can leave its native ID intact. Retire all its
          // aliases, but keep the identity check for any later appearance.
          for (const [name, id] of Object.entries(bindings)) if (id === spec.window) expired.add(name);
          for (const [name, ref] of controls) if (ref.window === spec.window) expired.add(name);
        } else if (as && spec.bindControl) {
          const window = spec.window!, item = result.control;
          const win = checkFrame(window);
          if (!native(result.window) || !sameWindow(win, result.window)) throw new Error("Control window changed before binding");
          const element = item?.element;
          if (!item?.bounds || item.enabled === false || !isRect(item.bounds) || typeof element !== "string" ||
              !/^(uia|ax|atspi):[a-f0-9]{24}$/.test(element) || !element.startsWith(`${current.controls ?? "uia"}:`)) {
            throw new Error("Control has no usable native reference and bounds. Inspect again.");
          }
          controls.set(as, { window, item });
          bindings[as] = element;
        } else if (as) {
          const win = binding(spec, result.window, current, origin);
          if (!validWindow(win.id, !!target.windowsEvents)) throw new Error("Invalid window ID");
          if (frames.has(win.id)) checkFrame(win.id);
          frames.set(win.id, win);
          bindings[as] = win.id;
        } else if (spec.window && frames.has(spec.window)) checkFrame(spec.window);
        if (spec.condition === "controlGone") {
          const fields = Object.entries(spec.control!);
          for (const [name, ref] of controls) {
            if (ref.window === spec.window && fields.every(([key, value]) => ref.item[key] === value)) expired.add(name);
          }
        }
        if (spec.condition === "foreground" && result.window) previousWindow = result.window.id;
        check.matched = true;
        reply = undefined;
        continue;
      }
      const group = part.steps.map((step, i) => {
        try {
          const window = step.window && resolveId(step.window);
          if (window) checkFrame(window);
          if (step.element?.startsWith("$")) {
            const ref = controls.get(step.element);
            if (!ref || expired.has(step.element)) throw new Error("Control binding is closed or unbound");
            checkFrame(ref.window);
            return { ...step, window: ref.window, element: bindings[step.element] };
          }
          return window ? { ...step, window } : step;
        } catch (error) { throw new Error(`Step ${i + 1}: ${error instanceof Error ? error.message : error}`); }
      });
      const request = segment(group);
      const id = sequenceWindow(request);
      const guard = id ? checkFrame(id) : undefined;
      // Do not reuse a preflight, crop or prior segment's cached bounds. The
      // native press guard independently verifies the resolved token and box.
      const plan = !part.offset ? first! : await planSequence(request, current, animated, elementResolver(target, signal, session));
      signal.throwIfAborted();
      if (group.some(step => step.action !== "wait")) beforeInput = current;
      source = plan.source;
      const result = decode(await target.invoke({ action: "sequence", steps: plan.steps, stepGuards: plan.stepGuards, guard,
        monitors, lease: session.lease, previousWindow, autoActivate: targeted && session.windowManagement === true &&
          plan.steps.some(s => s.action === "key" || s.action === "type" || s.action === "paste") }, signal));
      signal.throwIfAborted();
      if (result?.completed !== plan.steps.length || (current.portal ? result.sent !== true : result.sent === false ||
          !Number.isSafeInteger(result.cursor?.x) || !Number.isSafeInteger(result.cursor?.y))) throw new Error("Sequence segment not confirmed");
      for (const [i, step] of plan.steps.entries()) {
        if (step.action === "wait") continue;
        origin = plan.stepGuards?.[i] ?? guard;
        if (["click", "mouseup", "key", "type", "paste"].includes(step.action)) previousWindow = origin?.id;
      }
      if (!current.portal) current = { ...current, cursor: result.cursor };
      reply = result;
    } catch (error) {
      const problem = failure(error, total, part.offset, true, source);
      problem.observation = { data: { waits, bindings } };
      throw problem;
    }
  }
  return { data: { sent: true, completed: total, waits, bindings, cursor: current.cursor, systemCursor: current.cursor }, reply };
}
