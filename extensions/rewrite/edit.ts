import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, readFile, realpath, writeFile } from "node:fs/promises";
import {
  createEditToolDefinition, type EditOperations, type EditToolInput, type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import type { Options } from "./config.ts";
import { PendingEdits, retryParameters, type PreparedEdit, type RetryInput } from "./retry.ts";

const local: EditOperations = {
  readFile: path => readFile(path),
  writeFile: (path, content) => writeFile(path, content, "utf8"),
  async access(path) {
    try {
      await access(path, constants.R_OK | constants.W_OK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // Pi tries alternative spellings only if the entry itself is missing.
      // A dangling symlink must not redirect an edit to a different file.
      await lstat(path);
      throw new Error("Error code: ENOENT", { cause: error });
    }
  },
};

type EditTool = ReturnType<typeof createEditToolDefinition>;
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const stale = "Edit retry no longer matches the file or workspace. Read it again and send a complete edit.";

// Only Pi's pre-write matching errors qualify. These messages use original
// zero-based indexes; Pi stops at the first one, so don't claim the rest passed.
function problem(message: string, data: Buffer, edits: EditToolInput["edits"]): { reason: string; ambiguous?: number } | undefined {
  const overlap = /^(edits\[\d+\] and edits\[\d+\] overlap) in /.exec(message);
  if (overlap) return { reason: overlap[1] + ". Use disjoint ranges." };
  const missing = /^Could not find (?:the exact text|edits\[(\d+)\]) in /.exec(message);
  if (missing) return { reason: `edits[${missing[1] ?? 0}] not found. Match oldText exactly.` };
  const duplicate = /^Found (\d+) occurrences of (?:the text|edits\[(\d+)\]) in /.exec(message);
  if (!duplicate) return;
  const index = Number(duplicate[2] ?? 0);
  const text = edits[index].oldText.replace(/\r\n?/g, "\n");
  const file = data.toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines: number[] = [];
  let cursor = 0, line = 1;
  for (let i = file.indexOf(text); i !== -1 && lines.length < 5; i = file.indexOf(text, i + text.length)) {
    for (; cursor < i; cursor++) if (file[cursor] === "\n") line++;
    lines.push(line);
  }
  const locations = lines.length ? ` (exact hits at lines ${lines.join(", ")}${lines.length < Number(duplicate[1]) ? ", …" : ""})` : "";
  return { reason: `edits[${index}] matches ${duplicate[1]} locations${locations}. Add context.`, ambiguous: index };
}

function prepare(native: EditTool, pending: PendingEdits, raw: unknown): PreparedEdit {
  const args = raw as RetryInput | undefined;
  if (args?.retry != null) return pending.expand(args);
  const input = native.prepareArguments!(args && { ...args });
  // Pi can coerce a single object into an array. Check the native shape
  // before the retry schema's optional fields could admit a partial edit.
  if (!Array.isArray(input?.edits)) throw new Error("Provide an array of edits.");
  for (const edit of input.edits) {
    if (edit?.oldText == null || edit?.newText == null) throw new Error("Fresh edits require both oldText and newText.");
    if ("index" in edit && edit.index != null) throw new Error("An edit index requires a retry ID.");
  }
  return input;
}

export function registerEditRetry(pi: ExtensionAPI, options: Options, pending: PendingEdits): void {
  const calls = new Map<string, { path: string; retry?: string; generation: number }>();
  let publish: ((retry: boolean) => void) | undefined;
  let advertised = false;
  let installed = false;

  // The same factory runs behind SSH's logical path translation and locally.
  // The input has already been expanded, validated and authorized by Pi.
  const factory: typeof createEditToolDefinition = (cwd, settings) => {
    installed = true;
    const native = createEditToolDefinition(cwd, settings);
    const ops = settings?.operations ?? local;
    return {
      ...native,
      parameters: advertised ? retryParameters as EditTool["parameters"] : native.parameters,
      prepareArguments: raw => prepare(native, pending, raw),
      renderCall(args, theme, context) {
        // The transcript holds a delta, not a valid standalone diff. Show the
        // checked, complete diff from Pi's result instead of previewing a subset.
        return native.renderCall!(args, theme, (args as RetryInput)?.retry ? { ...context, argsComplete: false } : context);
      },
      async execute(id, input: PreparedEdit, signal, update, ctx) {
        const call = calls.get(id);
        if (input.retry != null || call?.retry != null) {
          if (!call || !options.editRetry || call.retry !== input.retry || call.generation !== pending.generation) throw new Error(stale);
        } else if (!call || !options.editRetry) {
          return native.execute(id, input, signal, update, ctx);
        }
        const batch = input.retry ? pending.take(input.retry, call.path) : undefined;
        if (batch && batch.edits.length !== input.edits.length) throw new Error(stale);
        let snapshot: Buffer | undefined;
        let resolved = "";
        const target = async (path: string) => JSON.stringify([
          cwd, path, settings?.operations ? "ssh" : await realpath(path),
        ]);
        const current = () => options.editRetry && call.generation === pending.generation && !signal?.aborted &&
          (!batch || batch.expires > Date.now());
        const operations: EditOperations = {
          access: ops.access,
          async readFile(path) {
            const data = await ops.readFile(path);
            if (batch) {
              const key = await target(path);
              if (signal?.aborted) throw new Error("Operation aborted");
              if (!current() || batch.target !== key || batch.digest !== digest(data)) throw new Error(stale);
            }
            resolved = path;
            snapshot = data;
            return data;
          },
          async writeFile(path, content) {
            snapshot = undefined; // A write error may mean the write actually happened.
            if (pending.available) pending.forget(await target(path));
            if (signal?.aborted) throw new Error("Operation aborted");
            if (batch && !current()) throw new Error(stale);
            return ops.writeFile(path, content);
          },
        };
        try {
          // Keep Pi's own mutation queue, lookup, matching, diff and single write.
          return await createEditToolDefinition(cwd, { operations }).execute(id, input, signal, update, ctx);
        } catch (error) {
          if (!snapshot || !current() || !(error instanceof Error)) throw error;
          const issue = problem(error.message, snapshot, input.edits);
          if (!issue) throw error;
          const key = await target(resolved).catch(() => undefined);
          if (!key || !current()) throw error;
          const token = pending.save(call.path, input.edits, key, digest(snapshot), issue.ambiguous);
          if (!token) throw error;
          throw new Error(`${issue.reason} Nothing written. Same path, retry="${token}" (5 min), only corrections by index.`);
        }
      },
    };
  };

  function refresh(): void {
    const show = options.editRetry && pending.available;
    if (publish && show !== advertised) publish(show);
  }
  pi.on("before_agent_start", (_event, ctx) => {
    if (publish) return refresh();
    if (!options.editRetry) return;
    const edit = pi.getAllTools().find(tool => tool.name === "edit");
    if (!edit || (edit.sourceInfo.source === "builtin" && !edit.promptGuidelines?.length)) return;
    const ssh = pi.getCommands().find(cmd => cmd.name === "ssh" || cmd.name === "ssh-connect");
    if (edit.sourceInfo.source !== "builtin" && edit.sourceInfo.path !== ssh?.sourceInfo.path) return;
    publish = show => {
      advertised = show;
      const active = pi.getActiveTools();
      // An older SSH extension must never be displaced by a local edit tool.
      if (ssh) pi.events.emit("ssh-remote:edit-retry-v1", factory);
      else pi.registerTool(factory(ctx.cwd));
      if (!active.includes("edit") && pi.getActiveTools().includes("edit")) pi.setActiveTools(active);
    };
    publish(false);
  });
  pi.on("tool_execution_start", event => {
    if (publish && event.toolName === "edit" && event.parentToolCallId === undefined) {
      calls.set(event.toolCallId, { path: event.args?.path, retry: event.args?.retry ?? undefined, generation: pending.generation });
    }
  });
  pi.on("tool_call", event => {
    if (event.toolName !== "edit") return;
    const call = calls.get(event.toolCallId);
    const { path, retry, edits } = event.input as RetryInput;
    if (call?.retry == null && retry == null && !(Array.isArray(edits) && edits.some(e => e?.index != null))) return;
    // Older SSH and disabled native tools may accept unknown keys. Never let
    // a stale patch run as a standalone edit; leave unrelated owners alone.
    if (!installed) {
      const source = pi.getAllTools().find(t => t.name === "edit")?.sourceInfo;
      if (source?.source !== "builtin" && !pi.getCommands().some(cmd =>
        (cmd.name === "ssh" || cmd.name === "ssh-connect") && cmd.sourceInfo.path === source?.path)) return;
    }
    if (!installed || !call || !retry || event.parentToolCallId !== undefined || call.retry !== retry || call.path !== path) {
      return { block: true, reason: stale };
    }
  });
  pi.on("tool_execution_end", event => {
    if (event.toolName === "edit") calls.delete(event.toolCallId);
    if (event.toolName === "edit" || advertised) refresh();
  });
  pi.on("session_tree", () => pending.clear());
  pi.on("session_shutdown", () => calls.clear());
}
