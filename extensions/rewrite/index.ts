import { isBashToolResult, isToolCallEventType, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { configure } from "./config.ts";
import { counters, presentBash, summary } from "./display.ts";
import { registerEditRetry } from "./edit.ts";
import { PendingEdits } from "./retry.ts";
import { SessionLogs } from "./output.ts";
import { RemoteLogs, SESSION_READ, type SessionRead } from "./remote.ts";
import { plan } from "./rewrite.ts";

const commands = [
  { value: "stats", label: "stats", description: "Show Bash output statistics" },
  { value: "reset", label: "reset", description: "Clear session statistics" },
];

type Request = { command: string; limit: number; group: boolean; note?: string };

export default function rewrite(pi: ExtensionAPI) {
  const retries = new PendingEdits();
  const options = configure(pi, () => retries.clear());
  registerEditRetry(pi, options, retries);
  const logs = new SessionLogs();
  const pending = new Map<string, Request>();
  let stats = counters();
  let remote = false;
  let sessionLogs: RemoteLogs | undefined;

  pi.events.on("ssh-remote:environment", value => {
    retries.clear(); // Connection changes and remote cwd changes invalidate edit targets.
    const e = value as { action?: string; status?: string; sessionReadV1?: boolean } | undefined;
    if (e?.action === "disconnect" ||
        (e?.status === "succeeded" && (e.action === "connect" || e.action === "exit"))) {
      pending.clear(); // A late result must not enter the next connection's log store.
      remote = e.action !== "exit";
      sessionLogs = e.action === "connect" && e.sessionReadV1 ? new RemoteLogs() : undefined;
    }
  });
  pi.events.on(SESSION_READ, value => {
    const query = value as SessionRead;
    if (!sessionLogs || typeof query?.respond !== "function") return;
    const text = sessionLogs.read(query);
    if (text !== undefined) query.respond(text);
  });

  pi.registerToolRenderer(presentBash);
  pi.registerCommand("rewrite", {
    description: "Bash output statistics · configure in /99settings",
    getArgumentCompletions(prefix) {
      const input = prefix.trimStart();
      const items = commands.filter(({ value }) => value.startsWith(input) && value !== input);
      return items.length ? items : null;
    },
    async handler(args, ctx) {
      const choice = args.trim() || "stats";
      if (choice === "stats") {
        const location = remote ? (sessionLogs ? "SSH" : "SSH previews unavailable") : "";
        ctx.ui.notify(summary(stats, options, location), "info");
      } else if (choice === "reset") {
        stats = counters();
        ctx.ui.notify("Rewrite statistics cleared.", "info");
      } else {
        ctx.ui.notify("Usage: /rewrite [stats|reset]\nSettings: /99settings → Rewrite", "warning");
      }
    },
  });

  pi.on("tool_call", event => {
    if (options.mode === "off" || event.parentToolCallId !== undefined || (remote && !sessionLogs) ||
        !isToolCallEventType("bash", event) || typeof event.input.command !== "string") return;
    const change = remote ? undefined : plan(event.input.command, options.mode);
    if (change) event.input.command = change.command;
    pending.set(event.toolCallId, {
      command: event.input.command, limit: options.limitKiB * 1024, group: options.mode !== "budget", note: change?.note,
    });
  });
  pi.on("tool_execution_end", event => { pending.delete(event.toolCallId); });
  pi.on("tool_result", async event => {
    if (!isBashToolResult(event) || event.parentToolCallId !== undefined ||
        event.content.length !== 1 || event.content[0].type !== "text") return;
    const request = pending.get(event.toolCallId);
    if (!request) return;
    const text = event.content[0].text;
    const command = typeof event.input.command === "string" ? event.input.command : "";
    const same = command === request.command;
    const ssh = sessionLogs;
    const view = await logs.format(event, text, request.limit, {
      command, group: same && request.group, note: same ? request.note : undefined, remote: ssh,
    });
    stats.calls++;
    stats.remote += Number(!!ssh);
    stats.rewrites += Number(same && !!request.note);
    stats.grouped += Number(!!view.grouped);
    stats.previews += Number(!!view.preview);
    stats.failures += Number(!!view.storageFailed);
    stats.before += Buffer.byteLength(text);
    stats.after += Buffer.byteLength(view.text);
    if (view.text === text) return;
    const display = view.preview ?? (view.grouped ? "grouped" : undefined);
    const details = display || (ssh && event.details) ? { ...event.details, rewriteView: display } : undefined;
    // Pi's own temporary path is local to the host, not the SSH filesystem.
    if (ssh && details) {
      delete details.fullOutputPath;
      delete details.fullOutputError;
    }
    return { content: [{ type: "text", text: view.text }], details, structuredContent: event.structuredContent };
  });
  pi.on("session_shutdown", async () => {
    retries.clear();
    pending.clear();
    sessionLogs = undefined;
    await logs.close();
  });
}
