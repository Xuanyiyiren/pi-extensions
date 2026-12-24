import { randomBytes } from "node:crypto";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead, type ReadToolInput } from "@earendil-works/pi-coding-agent";

export const SESSION_PREFIX = "pi-session://rewrite/";
export const SESSION_READ = "ssh-remote:session-read-v1";
export type SessionRead = ReadToolInput & { respond: (text: string) => void };

// Opaque handles, scoped to one SSH connection. No host file access or remote writes.
export class RemoteLogs {
  private readonly items = new Map<string, string>();
  private bytes = 0;
  constructor(private readonly capacity = 8 * 1024 * 1024) {}

  store(text: string): string | undefined {
    const size = Buffer.byteLength(text);
    if (size > this.capacity) return;
    for (const [key, value] of this.items) {
      if (this.bytes + size <= this.capacity && this.items.size < 128) break;
      this.items.delete(key);
      this.bytes -= Buffer.byteLength(value);
    }
    const ref = SESSION_PREFIX + randomBytes(12).toString("hex");
    this.items.set(ref, text);
    this.bytes += size;
    return ref;
  }

  // Virtual logs bypass Pi's file reader. Use its native bounds, not the Bash preview budget.
  read({ path, offset = 1, limit = DEFAULT_MAX_LINES }: ReadToolInput): string | undefined {
    const data = this.items.get(path);
    if (data === undefined || !Number.isSafeInteger(offset) || offset < 1 ||
        !Number.isSafeInteger(limit) || limit < 1) return;
    const lines = data.split("\n");
    if (offset > lines.length) return;
    const end = Math.min(lines.length, offset - 1 + Math.min(limit, DEFAULT_MAX_LINES));
    const range = lines.slice(offset - 1, end).join("\n");
    if (end === lines.length && Buffer.byteLength(range) <= DEFAULT_MAX_BYTES) return range;

    const more = (next: number) => `\n\n[Use offset=${next} to continue.]`;
    const result = truncateHead(range, { maxBytes: DEFAULT_MAX_BYTES - more(lines.length).length });
    if (result.firstLineExceedsLimit) {
      // A shell cannot open an in-memory reference. Skip only the oversized line.
      const note = `\n[SSH log line ${offset}: prefix only.]` + (offset < lines.length ? more(offset + 1) : "");
      const prefix = Buffer.from(lines[offset - 1]).subarray(0, DEFAULT_MAX_BYTES - Buffer.byteLength(note));
      return new TextDecoder().decode(prefix, { stream: true }) + note;
    }
    return result.content + more(result.truncated ? offset + result.outputLines : end + 1);
  }
}
