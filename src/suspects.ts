import { basename } from "node:path";
import type { CmdRow, Store } from "./store.ts";

/** Kinds of shell command that change files without leaving an Edit or Write record. */
const MUTATORS: Array<[string, RegExp]> = [
  [
    "formatter",
    /\b(prettier|trunk\s+(fmt|check)|dart\s+(format|fix)|swiftformat|swiftlint\b.*--fix|eslint\b.*--fix|biome\s+(format|check|lint)|ruff\s+(format|check\b.*--fix)|black|gofmt|rustfmt|cargo\s+(fmt|fix|clippy\b.*--fix)|clang-format|shfmt|ktlint\b.*-F|taplo|toml-tidy|markdownlint\b.*--fix|rubocop\b.*-[aA]|stylua|sort-package-json)\b/,
  ],
  [
    "git",
    /\bgit\b[^|;&]*\s(checkout|restore|reset|stash|merge|rebase|pull|cherry-pick|revert|apply|am|switch|commit|mv|rm|clean)\b/,
  ],
  [
    "generator",
    /\b(build_runner|gen-l10n|pub\s+get|pod\s+install|xcodegen|tuist\s+generate|(bun|npm|pnpm|yarn)\s+(install|add|remove|update|i)\b|bundle\s+(install|update)|cargo\s+(add|update)|codegen|flutter\s+create|melos\s+bootstrap)\b/,
  ],
  ["in-place edit", /\b(sed\s+(-[a-zA-Z]*i|--in-place)|perl\s+-[a-zA-Z]*p[a-zA-Z]*i|awk\s+-i|patch\s+-p|truncate)\b/],
  ["file move", /(^|[\s;&|(])(mv|cp|rm|ln|touch|rsync|install|unzip|tar)\s/],
  ["script", /(^|[\s;&|(])(python3?|node|bun|ruby|deno|tsx|osascript)\s/],
];

/** The part of a command line before its first here-document. The body of a here-document is data. */
const headOf = (command: string): string => command.split(/<<-?\s*['"]?\w+/)[0]!;

/**
 * The files that a command line redirects its output into.
 * A `>` inside quotes is text, as in `rg "a => b"`, and so is one that belongs to `=>`, `->` or `>=`.
 * `/dev/null` and a file descriptor are not files.
 */
export function redirectTargets(command: string): string[] {
  const head = headOf(command);
  const targets: string[] = [];
  let quote = "";
  for (let i = 0; i < head.length; i++) {
    const c = head[i]!;
    if (quote !== "") {
      if (c === quote) quote = "";
      else if (c === "\\" && quote === '"') i++;
      continue;
    }
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c !== ">") continue;
    const before = head[i - 1] ?? "";
    if (before === "=" || before === "-" || before === "<") continue;
    let j = i + 1;
    if (head[j] === ">") j++;
    if (head[j] === "=" || head[j] === "&" || head[j] === "(") continue;
    while (head[j] === " ") j++;
    // The target is one word. Quotes around it, or around a part of it, are not part of the name.
    let word = "";
    let inside = "";
    for (; j < head.length; j++) {
      const d = head[j]!;
      if (inside !== "") {
        if (d === inside) inside = "";
        else word += d;
      } else if (d === '"' || d === "'") inside = d;
      else if (/[\s;&|<>()]/.test(d)) break;
      else word += d;
    }
    i = j - 1;
    if (word !== "" && word !== "/dev/null") targets.push(word);
  }
  return targets;
}

/** Every way a command line could have changed a file. One line often chains several commands. */
export function mutatorKinds(command: string): string[] {
  const head = headOf(command);
  const kinds = MUTATORS.filter(([, pattern]) => pattern.test(head)).map(([kind]) => kind);
  if (redirectTargets(command).length > 0) kinds.push("redirect");
  return kinds;
}

/** The first way a command could have changed a file, or null when it only reads. */
export function mutatorKind(command: string): string | null {
  return mutatorKinds(command)[0] ?? null;
}

/** The statement of a long command line that names the file, or failing that, the one that can write. */
export function excerpt(command: string, name: string): string {
  // A here-document's body is shown as an ellipsis: the line that starts it says what the command does.
  const parts = command.split(/(<<-?\s*['"]?\w+['"]?)/);
  const flat = (parts.length > 1 ? `${parts[0]}${parts[1]} …` : command).replace(/\s+/g, " ").trim();
  let at = flat.indexOf(name);
  if (at < 0) {
    for (const [, pattern] of MUTATORS) {
      const m = pattern.exec(flat);
      if (m) {
        at = m.index;
        break;
      }
    }
  }
  if (at <= 0) return flat;
  const before = flat.slice(0, at);
  const cut = Math.max(before.lastIndexOf("&& "), before.lastIndexOf("; "), before.lastIndexOf("| "));
  return cut < 0 ? flat : flat.slice(cut + (flat[cut] === "&" ? 3 : 2));
}

export interface Suspect extends CmdRow {
  kind: string | null;
  /** Milliseconds between the command's start and the file's last write. Negative when it started after. */
  before: number;
  score: number;
}

/**
 * Commands that were running when a file was last written.
 * A command is recorded when it starts, so one that started up to `window` before the write is a candidate.
 */
export function suspectsNear(store: Store, file: string, top: string, mtime: number, window = 120_000): Suspect[] {
  const name = basename(file);
  const out: Suspect[] = [];
  for (const cmd of store.cmdsBetween(mtime - window, mtime + 2000)) {
    const inRepo = cmd.cwd === top || cmd.cwd.startsWith(`${top}/`) || cmd.command.includes(top);
    const mentions = cmd.command.includes(name);
    if (!inRepo && !mentions) continue;
    const kind = mutatorKind(cmd.command);
    if (kind === null && !mentions) continue;
    const before = mtime - cmd.ts;
    const score =
      (mentions ? 4 : 0) + (kind !== null ? 2 : 0) + (kind === "formatter" ? 1 : 0) - Math.abs(before) / window;
    out.push({ ...cmd, kind, before, score });
  }
  out.sort((a, b) => b.score - a.score);
  // A command that names the file outranks every command that merely ran nearby.
  const named = out.filter((s) => s.command.includes(name));
  return (named.length > 0 ? named : out).slice(0, 3);
}
