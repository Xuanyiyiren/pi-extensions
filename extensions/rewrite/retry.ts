import { randomBytes } from "node:crypto";
import type { EditToolInput } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";

// Advertise this shape only while a failed batch can actually be retried.
export const retryParameters = Type.Object({
  path: Type.String({ description: "File path; same spelling on retry." }),
  retry: Type.Optional(Type.String({ description: "ID from failed edit. Omitted blocks and fields are retained." })),
  edits: Type.Array(Type.Object({
    index: Type.Optional(Type.Integer({ minimum: 0, description: "Zero-based block index. Required only on retry." })),
    oldText: Type.Optional(Type.String({ description: "Unique exact text. On retry, context added around one copy of the prior oldText is preserved if newText is omitted." })),
    newText: Type.Optional(Type.String({ description: "Replacement. Fresh edits require both texts. Use \"\" to delete." })),
  })),
});
export type RetryInput = Static<typeof retryParameters>;
type Correction = RetryInput["edits"][number];
type Edit = EditToolInput["edits"][number];
export type PreparedEdit = EditToolInput & { retry?: string };
type Batch = EditToolInput & {
  target: string;
  digest: string;
  ambiguous?: number;
  expires: number;
  timer: NodeJS.Timeout;
};

const ttl = 5 * 60_000;
const maxBatches = 8;
const maxBytes = 512 * 1024;
const invalid = "Invalid or expired edit retry. Send a complete edit for the current file.";

// Adding context to disambiguate a match must not delete that context. Only
// splice around one literal occurrence, never choose between repeated copies.
function correct(base: Edit, update: Correction, ambiguous: boolean): Edit {
  const { oldText, newText } = update;
  if ((oldText == null && newText == null) || (oldText != null && (typeof oldText !== "string" || !oldText)) ||
      (newText != null && typeof newText !== "string")) {
    throw new Error("Each retry index needs oldText, newText or both. Use newText: \"\" for deletion.");
  }
  if (newText != null) return { oldText: oldText ?? base.oldText, newText };
  // Pi compares line endings as LF and restores the target file's endings.
  const before = oldText!.replace(/\r\n?/g, "\n");
  const previous = base.oldText.replace(/\r\n?/g, "\n");
  const start = before.indexOf(previous);
  if (start < 0) {
    if (ambiguous || before.split("\n").length > previous.split("\n").length) {
      throw new Error("Context must contain the previous oldText exactly once. Otherwise include newText explicitly.");
    }
    return { oldText: before, newText: base.newText };
  }
  if (before.indexOf(previous, start + 1) !== -1) {
    throw new Error("Context contains the previous oldText more than once. Include newText explicitly.");
  }
  return { oldText: before, newText: before.slice(0, start) + base.newText + before.slice(start + previous.length) };
}

export class PendingEdits {
  private readonly entries = new Map<string, Batch>();
  generation = 0;

  private drop(id: string): void {
    clearTimeout(this.entries.get(id)?.timer);
    this.entries.delete(id);
  }

  clear(): void {
    this.generation++;
    for (const id of this.entries.keys()) this.drop(id);
  }

  get available(): boolean {
    return this.entries.size > 0;
  }

  forget(target: string): void {
    for (const [id, entry] of this.entries) if (entry.target === target) this.drop(id);
  }

  save(path: string, edits: Edit[], target: string, digest: string, ambiguous?: number): string | undefined {
    if (typeof path !== "string" || edits.length > 256) return;
    let bytes = Buffer.byteLength(path);
    for (const edit of edits) {
      bytes += Buffer.byteLength(edit.oldText) + Buffer.byteLength(edit.newText);
      if (bytes > maxBytes) return;
    }
    if (this.entries.size >= maxBatches) this.drop(this.entries.keys().next().value!);
    const id = randomBytes(8).toString("hex");
    const copy = edits.map(({ oldText, newText }) => ({ oldText, newText }));
    const timer = setTimeout(() => this.entries.delete(id), ttl).unref();
    this.entries.set(id, { path, edits: copy, target, digest, ambiguous, expires: Date.now() + ttl, timer });
    return id;
  }

  private lookup(id: string, path: string): Batch {
    const entry = this.entries.get(id);
    if (!entry || entry.expires <= Date.now() || entry.path !== path) throw new Error(invalid);
    return entry;
  }

  // Read-only preparation runs before Pi validation and every permission hook.
  // A blocked or malformed correction never alters the retained batch.
  expand(input: RetryInput): PreparedEdit {
    const { path, retry, edits } = input;
    if (!retry || typeof retry !== "string" || !Array.isArray(edits) || !edits.length ||
        Object.keys(input).some(k => k !== "path" && k !== "retry" && k !== "edits")) throw new Error(invalid);
    const batch = this.lookup(retry, path);
    const merged = batch.edits.slice();
    const seen = new Set<number>();
    for (const update of edits) {
      const index = update?.index;
      if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index >= merged.length || seen.has(index) ||
          Object.keys(update).some(k => k !== "index" && k !== "oldText" && k !== "newText")) {
        throw new Error(`Each correction needs a unique index from 0 to ${merged.length - 1} and only oldText and/or newText.`);
      }
      seen.add(index);
      merged[index] = correct(merged[index], update, batch.ambiguous === index);
    }
    return { path, retry, edits: merged };
  }

  // Parallel calls can both pass preflight. Only one may proceed to I/O.
  take(id: string, path: string): Batch {
    const entry = this.lookup(id, path);
    this.drop(id);
    return entry;
  }
}
