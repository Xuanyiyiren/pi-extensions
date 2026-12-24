import { stripVTControlCharacters } from "node:util";
import { toolExpansionHint } from "@99percentpeople/pi-shared-settings";
import type { ToolRendererResolver } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text, TruncatedText } from "@earendil-works/pi-tui";
import { modes, type Options } from "./config.ts";
import type { Preview } from "./output.ts";

export function counters() {
  return { calls: 0, rewrites: 0, previews: 0, grouped: 0, remote: 0, failures: 0, before: 0, after: 0 };
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const mib = bytes >= 1024 * 1024;
  return `${Number((bytes / (mib ? 1024 * 1024 : 1024)).toFixed(1))} ${mib ? "MiB" : "KiB"}`;
}

export function summary(stats: ReturnType<typeof counters>, options: Options, location: string): string {
  const mode = modes[options.mode].label;
  const header = ["Rewrite", mode, options.mode !== "off" && `${options.limitKiB} KiB`, location].filter(Boolean).join(" · ");
  if (!stats.calls) return `${header}\nNo Bash results yet.`;

  const changes = [
    stats.previews && `${stats.previews} previewed`,
    stats.grouped && `${stats.grouped} grouped`,
    stats.rewrites && `${stats.rewrites} rewritten`,
  ].filter(Boolean).join(" · ");
  return [
    header,
    `Bash   ${stats.calls} ${stats.calls === 1 ? "result" : "results"}${stats.remote ? ` · ${stats.remote} SSH` : ""}`,
    `Text   ${size(stats.before)} → ${size(stats.after)}`,
    changes && `       ${changes}`,
    stats.failures && `Log failures: ${stats.failures}`,
  ].filter(Boolean).join("\n");
}

function plain(line: string): string {
  return stripVTControlCharacters(line).replace(/\t/g, "  ").replace(/[\x00-\x1f\x7f-\x9f\uFFF9-\uFFFB]/g, "");
}

// Keep Pi's shell, timer and expansion controls. Only the display copy loses
// the stale native truncation warning and duplicate log path.
export const presentBash: ToolRendererResolver = (name, next) => {
  const base = next();
  const render = base?.renderResult;
  if (name !== "bash" || !render || base.renderShell === "self") return base;
  return {
    ...base,
    renderResult(result, options, theme, context) {
      const view: Preview | "grouped" | undefined = result.details?.rewriteView;
      const block = result.content[0];
      if (options.isPartial || !view || result.content.length !== 1 || block?.type !== "text" ||
          (view !== "grouped" && !block.text.startsWith(`[${view.title} · read "`))) {
        return render(result, options, theme, context);
      }

      const { truncation, fullOutputPath, fullOutputError, ...details } = result.details;
      const native = (content: typeof result.content) =>
        render({ ...result, content, details }, options, theme, { ...context, lastComponent: undefined });
      if (options.expanded) return native(result.content);

      // One visual row per line: wrapping a long hit must not push its heading off screen.
      const lines = block.text.split("\n").filter(line => line.trim());
      if (view !== "grouped") lines.shift();
      const search = view === "grouped" || view.search;
      const title = view === "grouped" ? "Grouped" : plain(view.title);
      const status = lines.at(-1)?.replace(/^Command exited with code (\d+)$/, "exit=$1");
      if (context.isError && status && title.startsWith(`${status} · `)) lines.pop();
      const row = new Container();
      row.addChild(new Spacer(1));
      for (const line of search ? lines.slice(0, 3) : lines.slice(-3)) {
        row.addChild(new TruncatedText(theme.fg("toolOutput", plain(line))));
      }
      if (view !== "grouped" || lines.length > 3) {
        const hint = toolExpansionHint(context);
        const label = theme.fg(context.isError ? "warning" : "muted", title);
        row.addChild(new Text(hint ? `${label} · ${hint}` : label, 0, 0));
      }
      row.addChild(native([]));
      return row;
    },
  };
};
