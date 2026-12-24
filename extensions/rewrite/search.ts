import { literalArgs } from "./rewrite.ts";

// Only a search producing numbered records, optionally scoped by cd or sliced by head/tail.
// An arbitrary pipeline can generate text that looks like path:line:match.
function numberedSearch(command: string): boolean {
  if (command.length > 16384 || /[\r\n]/.test(command)) return false;
  const simple = command.trim().replace(/^cd[ \t]+[\w./~-]+[ \t]*&&[ \t]*/, "")
    .replace(/[ \t]*\|[ \t]*(?:head|tail)(?:[ \t]+-(?:n[ \t]*)?\d+)?$/, "");
  const match = /^(?:rg|(?:git[ \t]+)?grep)([ \t].*)$/.exec(simple);
  const args = match && literalArgs(match[1]);
  if (!args) return false;
  let numbered = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--") break;
    if (!flag.startsWith("-")) continue;
    if (/^(?:-[egtmT]|--(?:regexp|glob|type|sort|max-count))$/.test(flag)) { i++; continue; }
    if (flag === "--line-number") numbered = true;
    else if (/^-[inSwF]+$/.test(flag)) numbered ||= flag.includes("n");
    else if (!/^--(?:hidden|no-ignore|fixed-strings|ignore-case|smart-case|word-regexp)$/.test(flag)) return false;
  }
  return numbered;
}

export function searchOutput(command: string, text: string): string {
  if (!numberedSearch(command) || /[\0\x1b]/.test(text) || /^\s*[[{]/.test(text)) return text;
  const lines = text.split("\n");
  const output: string[] = [];
  let changed = false;
  for (let i = 0; i < lines.length;) {
    const match = /^((?:[A-Za-z]:[\\/])?[^:\s\x00-\x1f]{1,500}\.[\w-]{1,16}):[1-9]\d*:/.exec(lines[i]);
    if (!match) { output.push(lines[i++]); continue; }
    const prefix = match[1] + ":";
    let end = i + 1;
    while (end < lines.length && lines[end].startsWith(prefix) &&
           /^[1-9]\d*:/.test(lines[end].slice(prefix.length))) end++;
    // Replacing at least one duplicate prefix with one newline always saves bytes.
    if (end - i >= 2) {
      output.push(prefix);
      while (i < end) output.push(lines[i++].slice(prefix.length));
      changed = true;
    } else {
      output.push(lines[i++]);
    }
  }
  return changed ? output.join("\n") : text;
}
