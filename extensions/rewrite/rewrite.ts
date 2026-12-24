import type { Mode } from "./config.ts";

export type Plan = { command: string; note: string };

// Only a single, simple command. Quotes are recognized for validation, never
// stripped from the executed command. Unknown syntax always passes through.
export function literalArgs(rest: string): string[] | undefined {
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(rest)) return;
  const token = /[ \t]+(?:'([^']*)'|"([^"\\$`!]*)"|([a-zA-Z0-9_./:@%+,=-]+))(?=[ \t]|$)/y;
  const words: string[] = [];
  let at = 0;
  while (at < rest.length) {
    token.lastIndex = at;
    const match = token.exec(rest);
    if (!match) return;
    words.push(match[1] ?? match[2] ?? match[3]);
    at = token.lastIndex;
  }
  return words;
}

// Only compact mode changes execution. Search grouping is strictly post-processing.
export function plan(command: string, mode: Mode): Plan | undefined {
  if (mode !== "compact" || command.length > 16384 || /[\r\n]/.test(command)) return;
  if (command === "git status") {
    return { command: "git status --short --branch", note: "git status --short --branch" };
  }
  const cargo = /^cargo[ \t]+(?:build|check)(?=[ \t]|$)/.exec(command);
  if (!cargo) return;
  const rest = command.slice(cargo[0].length);
  const args = literalArgs(rest);
  if (!args) return;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (["--workspace", "--release", "--all-targets", "--all-features", "--locked",
         "--offline", "--frozen", "--lib", "--bins", "--tests", "--no-default-features"].includes(flag)) continue;
    if (["-p", "--package", "--target", "--bin", "--features", "-F"].includes(flag) &&
        /^[a-zA-Z0-9_][a-zA-Z0-9_.,/-]*$/.test(args[++i] ?? "")) continue;
    return;
  }
  return { command: cargo[0] + " --quiet" + rest, note: "cargo --quiet" };
}
