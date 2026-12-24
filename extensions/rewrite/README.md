# Rewrite

[简体中文](README.zh-CN.md)

Rewrite groups numbered search hits by file, previews long Bash results and lets the model retry a failed `edit` with just the corrections. It works locally and over SSH.

Requires Pi 1.11 or later. Try `pi -e ./extensions/rewrite/index.ts` from the repository root.

## Settings

Open `/99settings` and type `rewrite`. Changes are saved immediately and apply to the next command.

**Bash mode**

| Mode | Effect |
| --- | --- |
| Grouped (default) | Preview long output and combine consecutive matches from the same file. |
| Compact | Also shorten plain local `git status` and quiet selected local `cargo build` and `cargo check` commands. |
| Preview only | Preview long output with the original search format. |
| Off | Show Pi's original results. |

**Preview size** includes the log reference. Choose 1, 2, 4, 8, 16 or 32 KiB (default 4 KiB).

**Edit retry** is on by default and independent of Bash mode. If a direct `edit` fails before writing because text is missing, ambiguous or overlapping, the error identifies the affected blocks and gives a retry ID. Send the same path and only the corrections, using zero-based indexes. For example, if the second block replaces `return 1;` with `return 2;` but matches twice:

```json
{"path":"src/check.ts","retry":"a7f3497d81ef260e","edits":[{"index":1,"oldText":"if (ready) return 1;"}]}
```

The result for that block is `if (ready) return 2;`. Omitted blocks and fields are retained. To disambiguate with `oldText` alone, include exactly one copy of the previous match. Rewrite preserves the added context. If the match itself also changes, supply both fields. Use `newText: ""` to delete.

Pi checks permissions and matches the complete batch again before a single write. Each retry is explicit. Use the latest ID after another match failure. If the file or workspace changes, read it again and submit a fresh edit.

Rewrite keeps up to eight failed batches in session memory for five minutes each (up to 256 blocks and 512 KiB of input text per batch). Switching sessions or SSH workspaces, reloading, or turning off **Edit retry** clears them. Remote retries require a compatible SSH Remote version.

## Results

Collapsed rows show the first search hits with their file heading, or the last few lines of other output. Expand the row to see the full preview and its log reference. Previews may omit diagnostics.

`/rewrite` or `/rewrite stats` shows session counts and Bash text size before and after formatting. These are UTF-8 bytes, not tokens or cost. `/rewrite reset` clears only the counters.

Searches, pipelines and remote commands run unchanged. Grouping applies to the final text, for example `rg -n Item src | head -100`. User shell escapes and nested calls such as Codemode are excluded.

## Logs

- **Local:** Rewrite uses Pi's log or saves a private temporary file. It removes its own files on normal shutdown, session switch or reload. A crash can leave files behind. If saving fails, the original result is kept.
- **SSH:** Open `pi-session://rewrite/…` with `read`, optionally with `offset` and `limit`. Each read returns up to 2,000 lines or 50 KiB. An oversized line is marked as a prefix. **SSH excerpt** means only part of the output is available; line numbers start at the excerpt.

Rewrite retains up to 128 logs and 8 MiB in memory per SSH connection, evicting the oldest first. Disconnect, reconnect, SSH exit or reload invalidates the references. Pi itself may write large output to a temporary file on the local host. SSH Remote versions without session references keep their original results.

## Development

Run `node --import tsx --test tests/rewrite.test.ts`, `bun run check` and `bun run pack:rewrite` from the workspace root.

## License

MIT
