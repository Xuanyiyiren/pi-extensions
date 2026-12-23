import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";
import { attachTask } from "./attachment.ts";
import {
  findTaskByReference,
  isTaskControllable,
  sendTaskSignal,
  settleDisconnectedTaskAfterSignal,
  tasks,
  waitForTaskEnd,
} from "./runtime.ts";
import type { BgTask } from "./types.ts";

const subcommands = {
  attach: "Tab for tasks · Live console or read-only final snapshot",
  kill: "Force-stop a running or disconnected task",
};

function parseArgs(args: string) {
  const input = args.trimStart();
  const [action] = input.split(/\s+/, 1);
  // Distinguish a bare subcommand from an empty task prefix; keep spaces inside names.
  return { action, reference: input === action ? undefined : input.slice(action.length).trimStart() };
}

function taskChoices(action: string) {
  const retained = Array.from(tasks.values());
  return action === "kill" ? retained.filter(isTaskControllable) : retained;
}

function taskLabel(task: BgTask): string {
  return `${task.id} [${task.mode}] ${task.name} (${task.status})`;
}

function taskCompletions(action: string, reference = "") {
  if (reference && findTaskByReference(reference)) return null;
  const key = reference.toLocaleLowerCase();
  // Pi replaces the entire argument prefix. Insert an ID even for a name match.
  const items = taskChoices(action)
    .filter(task => task.id.startsWith(reference) || task.name.toLocaleLowerCase().startsWith(key))
    .map(task => ({ value: `${action} ${task.id}`, label: taskLabel(task) }));
  return items.length ? items : null;
}

// After accepting a subcommand Pi closes the menu. The next Tab requests files
// instead of calling getArgumentCompletions. Keep that Tab local to /bg attach.
export function withAttachCompletion(current: AutocompleteProvider): AutocompleteProvider {
  return {
    triggerCharacters: current.triggerCharacters,
    async getSuggestions(lines, line, col, options) {
      const input = options.force && line === 0 ? (lines[0] ?? "").slice(0, col).trimStart() : "";
      if (input.startsWith("/bg ")) {
        const prefix = input.slice("/bg ".length);
        const { action, reference } = parseArgs(prefix);
        if (action === "attach") {
          const items = taskCompletions(action, reference);
          return items && { items, prefix };
        }
      }
      return current.getSuggestions(lines, line, col, options);
    },
    applyCompletion: current.applyCompletion.bind(current),
    shouldTriggerFileCompletion: current.shouldTriggerFileCompletion?.bind(current),
  };
}

export function registerBackgroundTaskCommands(pi: ExtensionAPI): void {
  pi.registerCommand("bg", {
    description: "Attach to a background task or kill it",
    getArgumentCompletions(prefix) {
      const { action, reference } = parseArgs(prefix);
      if (reference === undefined) {
        const items = Object.entries(subcommands)
          .filter(([name]) => name.startsWith(action) && name !== action)
          .map(([label, description]) => ({ value: label === "attach" ? "attach " : label, label, description }));
        return items.length ? items : null;
      }
      return Object.hasOwn(subcommands, action) ? taskCompletions(action, reference) : null;
    },
    async handler(args, ctx) {
      const { action, reference } = parseArgs(args.trim() || "attach");
      if (!Object.hasOwn(subcommands, action)) {
        ctx.ui.notify("Usage: /bg [attach|kill] [task ID or name]", "warning");
        return;
      }

      let task: BgTask | undefined;
      if (reference) {
        task = findTaskByReference(reference);
      } else {
        const choices = taskChoices(action);
        if (!choices.length) {
          ctx.ui.notify(action === "attach" ? "No background tasks." : "No running tasks.", "info");
          return;
        }
        const labels = choices.map(taskLabel);
        const choice = await ctx.ui.select(
          action === "attach" ? "Attach to which task? (finished snapshots are read-only; Ctrl+] to detach)" : "Kill which task?",
          labels,
        );
        if (!choice) return;
        task = choices[labels.indexOf(choice)];
      }
      if (!task || tasks.get(task.id) !== task) {
        ctx.ui.notify(reference ? `Task not found: ${reference}` : "Selected task is no longer available.", "error");
        return;
      }
      if (action === "attach") return attachTask(task, ctx);

      await task.transportExitPending?.catch(() => {});
      if (!isTaskControllable(task)) {
        ctx.ui.notify(`Task "${task.name}" is already ${task.status}.`, "warning");
        return;
      }

      try {
        await sendTaskSignal(task, "SIGKILL");
        await settleDisconnectedTaskAfterSignal(task);
      } catch (error) {
        ctx.ui.notify(`Failed to kill "${task.name}": ${error instanceof Error ? error.message : String(error)}`, "error");
        return;
      }

      await waitForTaskEnd(task, 500);
      ctx.ui.notify(`Stop requested for "${task.name}" (${task.id}); status: ${task.status}`, "info");
    },
  });
}
