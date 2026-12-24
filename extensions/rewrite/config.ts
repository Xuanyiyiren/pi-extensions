import {
  readSettingsNamespace,
  registerExtensionSettings,
  writeSettingsNamespace,
} from "@99percentpeople/pi-shared-settings";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const namespace = "rewrite";
const sizes = [1, 2, 4, 8, 16, 32];
export const modes = {
  group: { label: "Grouped", help: "Preview long output and group search hits by file." },
  compact: { label: "Compact", help: "Group hits and shorten local Git and Cargo output." },
  budget: { label: "Preview only", help: "Preview long output and keep the original search format." },
  off: { label: "Off", help: "Show Bash results as returned by Pi." },
};
export type Mode = keyof typeof modes;
export type Options = { mode: Mode; limitKiB: number; editRetry: boolean };
const modeKeys = Object.keys(modes) as Mode[];

export function normalize(value: unknown): Options {
  const input = value as Partial<Options> | undefined;
  return {
    mode: input?.mode && modeKeys.includes(input.mode) ? input.mode : "group",
    limitKiB: typeof input?.limitKiB === "number" && sizes.includes(input.limitKiB) ? input.limitKiB : 4,
    editRetry: input?.editRetry !== false,
  };
}

export function configure(pi: ExtensionAPI, clearRetries: () => void): Options {
  const current = readSettingsNamespace(namespace, normalize);
  registerExtensionSettings(pi, {
    namespace,
    title: "Rewrite",
    settings: () => [
      {
        id: "mode",
        label: "Bash mode",
        description: modes[current.mode].help,
        currentValue: modes[current.mode].label,
        values: modeKeys.map(key => modes[key].label),
      },
      {
        id: "limitKiB",
        label: "Preview size",
        description: "Maximum Bash preview size, including the log reference.",
        currentValue: current.limitKiB + " KiB",
        values: sizes.map(n => n + " KiB"),
      },
      {
        id: "editRetry",
        label: "Edit retry",
        description: "Retry a failed edit by sending only corrected blocks. Recheck the entire batch before writing.",
        currentValue: current.editRetry ? "On" : "Off",
        values: ["On", "Off"],
      },
    ],
    onChange(id, value, ctx) {
      const mode = id === "mode" && modeKeys.find(key => modes[key].label === value);
      const limitKiB = id === "limitKiB" && sizes.find(n => `${n} KiB` === value);
      const editRetry = id === "editRetry" && (value === "On" || value === "Off");
      if (!mode && !limitKiB && !editRetry) return;
      try {
        const next = readSettingsNamespace(namespace, normalize);
        if (mode) next.mode = mode;
        if (limitKiB) next.limitKiB = limitKiB;
        if (editRetry) next.editRetry = value === "On";
        writeSettingsNamespace(namespace, next);
        if (next.editRetry !== current.editRetry) clearRetries();
        Object.assign(current, next);
      } catch (error) {
        ctx.ui.notify("Could not save Rewrite settings. " + String(error), "error");
      }
    },
  });
  return current;
}
