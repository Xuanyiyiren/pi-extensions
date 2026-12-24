import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { BashToolDetails } from "@earendil-works/pi-coding-agent";
import { searchOutput } from "./search.ts";
import type { RemoteLogs } from "./remote.ts";

const bytes = Buffer.byteLength;
const diagnostic = /\b(?:error|fatal|failed|failure|fail|panic(?:ked)?|exception|traceback|assertion|denied)\b|错误|失败|錯誤|失敗/i;

// Respect UTF-8 boundaries, including a single line longer than the budget.
function clip(text: string, limit: number, tail = false): string {
  const b = Buffer.from(text);
  if (b.length <= limit) return text;
  let i = tail ? b.length - limit : limit;
  while ((b[i] & 0xc0) === 0x80) i += tail ? 1 : -1;
  return tail ? b.toString("utf8", i) : b.toString("utf8", 0, i);
}

function collapseRuns(text: string): string {
  const lines = text.split("\n");
  let write = 0;
  for (let i = 0; i < lines.length;) {
    let j = i + 1;
    while (j < lines.length && lines[j] === lines[i]) j++;
    const count = j - i;
    if (count >= 4 && (count - 1) * (lines[i].length + 1) > 24) {
      lines[write++] = lines[i];
      lines[write++] = "[repeated " + (count - 1) + " more times]";
    } else {
      for (let k = i; k < j; k++) lines[write++] = lines[k];
    }
    i = j;
  }
  lines.length = write;
  return lines.join("\n");
}

export function preview(input: string, limit: number, search: boolean): string {
  const plain = stripVTControlCharacters(input).replace(/\r\n?/g, "\n");
  // A detached tail can lose its heading or start halfway through a path.
  if (search) {
    if (bytes(plain) <= limit) return plain;
    const cut = clip(plain, limit - 48);
    const last = cut.lastIndexOf("\n");
    return (last > 0 ? cut.slice(0, last) : cut) + "\n[… more matches in log …]";
  }
  const text = collapseRuns(plain);
  if (bytes(text) <= limit) return text;
  const head = clip(text, Math.floor(limit * 0.22));
  const tail = clip(text, Math.floor(limit * 0.46), true);
  const hits = new Set<string>();
  const middle = text.slice(head.length, text.length - tail.length);
  for (const line of middle.split("\n")) {
    if (diagnostic.test(line)) hits.add(clip(line.trim(), 360));
    if (hits.size === 4) break;
  }
  const label = "\n[diagnostic matches]\n";
  const gap = "\n[… omitted …]\n";
  // Use the space for a longer tail when there were no diagnostics.
  if (!hits.size) return head + gap + clip(text, limit - bytes(head) - bytes(gap), true);
  const space = limit - bytes(head) - bytes(label) - bytes(gap) - bytes(tail);
  return head + label + clip([...hits].join("\n"), space) + gap + tail;
}

interface ShellResult {
  details?: BashToolDetails;
  structuredContent?: unknown;
  isError: boolean;
}

type FormatOptions = { command?: string; group?: boolean; note?: string; remote?: RemoteLogs };
export type Preview = { title: string; search: boolean };
export type ResultView = { text: string; grouped?: boolean; preview?: Preview; storageFailed?: boolean };

// Pi appends this notice to the displayed tail. On timeout it throws the text
// with a status line but no details. Never open a path parsed from that text.
const piNotice = /\n\n\[Showing (?:lines \d+-\d+(?: of \d+)?|last \S+ of line \d+)(?: \([^\n)]*\))?\. (?:Full output|Could not save the full output): [^\n]*\]((?:\n\nCommand [^\n]+)?)$/;

export class SessionLogs {
  private readonly dirs = new Set<string>();
  constructor(private readonly root = tmpdir()) {}

  private async remove(dir: string): Promise<void> {
    // Non-recursive. Only delete the fixed file in a directory we created.
    await unlink(join(dir, "output.log")).catch(() => {});
    await rmdir(dir).catch(() => {});
  }

  async close(): Promise<void> {
    for (const dir of this.dirs) await this.remove(dir);
    this.dirs.clear();
  }

  async format(
    event: ShellResult, text: string, limit: number,
    { command = "", group, note, remote }: FormatOptions = {},
  ): Promise<ResultView> {
    const prefix = note ? `[${note}]\n` : "";
    const details = event.details;
    const data = event.structuredContent as { exit_code?: number; output?: string; truncated?: boolean } | undefined;
    const truncated = !!details?.truncation?.truncated;
    const notice = truncated || (remote && event.isError) ? piNotice.exec(text) : null;
    const tail = notice ? text.slice(0, notice.index) : text;
    const visible = remote && notice ? tail + notice[1] : text;
    let file = details?.fullOutputPath;
    let source = visible;
    let partial = truncated || !!notice;
    // Only recover Pi's larger programmatic buffer if it still matches the visible tail.
    if (notice && truncated && file && tail.trimEnd() && typeof data?.output === "string" &&
        typeof data.truncated === "boolean" && data.output.trimEnd().endsWith(tail.trimEnd())) {
      source = data.output;
      partial = data.truncated;
    }
    const display = group && !event.isError ? searchOutput(command, source) : source;
    const grouped = display !== source;
    if (!truncated && !notice && bytes(display) <= limit) {
      return { text: bytes(display) + bytes(prefix) <= limit ? prefix + display : display, grouped };
    }
    const label = remote ? (partial ? "SSH excerpt" : "SSH preview") : "Preview";
    if (remote) {
      file = remote.store(source);
      if (!file) return { text: notice ? `[SSH excerpt]\n${visible}` : visible, storageFailed: true };
    } else if (!file) {
      if (details?.fullOutputError || details?.truncation?.truncated) {
        return { text, storageFailed: true };
      }
      let dir: string | undefined;
      try {
        dir = await mkdtemp(join(this.root, "pi-rewrite-"));
        file = join(dir, "output.log");
        await writeFile(file, text, { flag: "wx", mode: 0o600 });
        this.dirs.add(dir);
      } catch {
        if (dir) await this.remove(dir);
        return { text, storageFailed: true };
      }
    }
    const status = data?.exit_code && Number.isInteger(data.exit_code) ? `exit=${data.exit_code}` :
      event.isError ? /\n\n(Command (?:timed out after [\d.]+ seconds|aborted|terminated without an exit code))$/.exec(visible)?.[1] ?? "error" : undefined;
    const title = [status, label, note].filter(Boolean).join(" · ");
    const header = `[${title} · read ${JSON.stringify(file)}]\n`;
    const space = limit - bytes(header);
    if (space < 512) return { text: visible };
    const search = grouped || /--heading\b|(?:^|[\s;&|/\\])(?:rg|grep)(?:\.exe)?\s/.test(command);
    return { text: header + preview(display, space, search), preview: { title, search }, grouped };
  }
}
