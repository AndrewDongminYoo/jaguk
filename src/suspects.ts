import { basename } from "node:path";
import { readCommand, writtenFiles } from "./shell.ts";
import type { Segment } from "./shell.ts";
import type { CmdRow, Store } from "./store.ts";

/** Words that may stand before the program's name. */
// One flat repetition: a word, or an option of such a word. Nothing in it can match the same text in two ways.
const LEAD = String.raw`^(?:(?:sudo|command|env|time|exec|nohup|npx|bunx|pnpm|yarn|dlx|fvm|rbenv|pyenv|-\S+)\s+)*`;

/**
 * Kinds of shell command that change files without leaving an Edit or Write record.
 * Each pattern is tried on one simple command, with every quoted word replaced by `Q`,
 * so a program's name inside a search string or a here-document does not count.
 */
const MUTATORS: Array<[string, RegExp]> = [
  [
    "formatter",
    new RegExp(
      `${LEAD}(?:\\S*/)?(prettier|trunk\\s+(fmt|check)|dart\\s+(format|fix)|swiftformat|swiftlint\\b.*--fix|eslint\\b.*--fix|biome\\s+(format|check|lint)|ruff\\s+(format|check\\b.*--fix)|black|gofmt|rustfmt|cargo\\s+(fmt|fix|clippy\\b.*--fix)|clang-format|shfmt|ktlint\\b.*-F|taplo|toml-tidy|markdownlint\\b.*--fix|rubocop\\b.*-[aA]|stylua|sort-package-json)(\\s|$)`,
    ),
  ],
  [
    "git",
    /^(?:\S*\/)?git\b.*\s(checkout|restore|reset|stash|merge|rebase|pull|cherry-pick|revert|apply|am|switch|commit|mv|rm|clean)(\s|$)/,
  ],
  [
    "generator",
    new RegExp(
      `${LEAD}(?:\\S*/)?(\\S*build_runner|\\S+\\s+gen-l10n|(dart|flutter)\\s+pub\\s+(get|run\\s+build_runner)|pod\\s+install|xcodegen|tuist\\s+generate|(bun|npm|pnpm|yarn)\\s+(install|add|remove|update|i)|bundle\\s+(install|update)|cargo\\s+(add|update)|flutter\\s+create|melos\\s+bootstrap)(\\s|$)`,
    ),
  ],
  [
    "in-place edit",
    /^(?:\S*\/)?(sed\s+(-[a-zA-Z]*i|--in-place)|perl\s+-[a-zA-Z]*p[a-zA-Z]*i|awk\s+-i|patch\s|truncate\s)/,
  ],
  ["file move", /^(?:sudo\s+)?(?:\S*\/)?(mv|cp|rm|ln|touch|rsync|install|unzip|tar)(\s|$)/],
  ["script", new RegExp(`${LEAD}(?:\\S*/)?(python3?|node|bun|ruby|deno|tsx|osascript|bash|sh|zsh)(\\s|$)`)],
];

/** The ways one simple command could change a file. */
export function segmentKinds(segment: Segment): string[] {
  const kinds = MUTATORS.filter(([, pattern]) => pattern.test(segment.plain)).map(([kind]) => kind);
  if (
    segment.redirects.length > 0 ||
    (segment.argv[0] === "tee" && segment.argv.some((w, i) => i > 0 && !w.startsWith("-")))
  ) {
    kinds.push("redirect");
  }
  return kinds;
}

/** Every way a command line could change a file. One line often chains several commands. */
export function mutatorKinds(command: string): string[] {
  const kinds = new Set<string>();
  for (const segment of readCommand(command, "")) for (const kind of segmentKinds(segment)) kinds.add(kind);
  // In the order of the table, so that the first one is the most telling.
  const order = [...MUTATORS.map(([kind]) => kind), "redirect"];
  return order.filter((kind) => kinds.has(kind));
}

/** The first way a command could have changed a file, or null when it only reads. */
export function mutatorKind(command: string): string | null {
  return mutatorKinds(command)[0] ?? null;
}

/**
 * The files that a command line redirects its output into, as it wrote them.
 * A `>` inside quotes is text, as in `rg "a => b"`, and so is one that belongs to `=>`, `->`, `>=` or a test.
 * `/dev/null` and a file descriptor are not files.
 */
export function redirectTargets(command: string): string[] {
  return writtenFiles(command, "").map((f) => f.word);
}

/** A long scratch directory says nothing to the reader. Its file's name does. */
function shorten(command: string): string {
  const home = process.env.HOME ?? "";
  const short = command.replace(/(?:\/private)?\/(?:tmp|var\/folders)\/[^\s'"]*\/([^/\s'"]+)/g, "…/$1");
  return home === "" ? short : short.split(home).join("~");
}

/** The statement of a long command line that names the file, or failing that, the one that can write. */
export function excerpt(command: string, name: string): string {
  // A here-document's body is shown as an ellipsis: the line that starts it says what the command does.
  const parts = command.split(/((?<!<)<<(?!<)-?\s*['"]?\w+['"]?)/);
  const flat = shorten((parts.length > 1 ? `${parts[0]}${parts[1]} …` : command).replace(/\s+/g, " ").trim());
  let at = flat.indexOf(name);
  if (at < 0) {
    for (const piece of flat.split(/(?<=&& |; |\| )/)) {
      if (mutatorKind(piece.replace(/(&&|;|\|) $/, "")) !== null) {
        at = flat.indexOf(piece);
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
  /** Every way the command line can write files, the most telling first. */
  kinds: string[];
  kind: string | null;
  /** Milliseconds between the command's start and the file's last write. Negative when it started after. */
  before: number;
  score: number;
}

/**
 * Commands that were running when a file was last written, and that can write files.
 * A command is recorded when it starts, so one that started up to `window` before the write is a candidate.
 * A command that only reads is not one, even when it names the file.
 */
export function suspectsNear(store: Store, file: string, top: string, mtime: number, window = 120_000): Suspect[] {
  const name = basename(file);
  const out: Suspect[] = [];
  for (const cmd of store.cmdsBetween(mtime - window, mtime + 2000)) {
    const inRepo = cmd.cwd === top || cmd.cwd.startsWith(`${top}/`) || cmd.command.includes(top);
    const mentions = cmd.command.includes(name);
    if (!inRepo && !mentions) continue;
    const kinds = mutatorKinds(cmd.command);
    const kind = kinds[0] ?? null;
    if (kind === null) continue;
    const before = mtime - cmd.ts;
    const score = (mentions ? 4 : 0) + (kind === "formatter" ? 1 : 0) - Math.abs(before) / window;
    out.push({ ...cmd, kinds, kind, before, score });
  }
  out.sort((a, b) => b.score - a.score);
  // A command that names the file outranks every command that merely ran nearby.
  const named = out.filter((s) => s.command.includes(name));
  return (named.length > 0 ? named : out).slice(0, 3);
}
