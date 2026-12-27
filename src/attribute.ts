import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, normalize, relative, resolve } from "node:path";
import { blame, findRepo, repoName } from "./git.ts";
import type { CommitInfo, Repo } from "./git.ts";
import { splitLines } from "./patch.ts";
import { norm, replay } from "./replay.ts";
import type { Credit, Evidence, ReplayEvent } from "./replay.ts";
import type { Hunk } from "./types.ts";
import type { CmdRow, EditMeta, EditRow, Store } from "./store.ts";
import { ScriptText } from "./script-path.ts";
import { readCommand, resolveIn, writtenFiles } from "./shell.ts";
import type { Segment } from "./shell.ts";
import { segmentKinds } from "./suspects.ts";
import { recordedWorktrees } from "./worktrees.ts";

export interface LineBlame {
  n: number;
  text: string;
  /** The recorded edit that wrote the line, or null. */
  edit: EditMeta | null;
  evidence: Evidence | null;
  /** The commit that holds the line, or null when the line is not committed. */
  sha: string | null;
}

export interface FileBlame {
  path: string;
  repo: Repo | null;
  /** Path relative to the top of the checkout, or the file name outside a repository. */
  rel: string;
  /** False when the file is missing. */
  exists: boolean;
  /** False when git does not track the file. */
  tracked: boolean;
  binary: boolean;
  lines: LineBlame[];
  commits: Map<string, CommitInfo>;
  /** Every recorded edit of this file that was considered, oldest first. */
  history: Array<EditMeta & { foreign: boolean }>;
  /** Scripts and shell commands that were credited with lines, newest first. Each stands in for an edit. */
  scripted: EditMeta[];
}

export interface BlameOptions {
  /** Blame this content in place of the file on disk. */
  content?: string | null;
  /** Ask git about this revision in place of the working tree. */
  rev?: string;
  /** Ignore edits made after this time. */
  until?: number;
  /** Skip `git blame`. Every line then counts as not committed. */
  noGit?: boolean;
  /**
   * Leave out the evidence from scripts and shell commands.
   * That evidence needs to know when each line was committed, so it is not sound without git.
   */
  noScripted?: boolean;
}

/**
 * The spellings under which a transcript may have recorded a path.
 * A session records the path it was given, and git reports the resolved one. On macOS they differ for everything
 * under /tmp and /var, which are links into /private.
 */
export function pathAliases(path: string): string[] {
  const out = new Set([path]);
  try {
    out.add(realpathSync(path));
  } catch {
    // The file is gone. The spellings below still apply.
  }
  for (const p of [...out]) {
    if (/^\/private\/(tmp|var|etc)\//.test(p)) out.add(p.slice("/private".length));
    else if (/^\/(tmp|var|etc)\//.test(p)) out.add(`/private${p}`);
  }
  return [...out];
}

const sameRepoCaches = new WeakMap<Store, Map<string, boolean>>();

/**
 * The shared `.git` directory of a checkout whose top is `top`, read from the file system without running git.
 * A main checkout has a `.git` directory. A worktree has a `.git` file that points into the main one.
 */
function commonDirOf(top: string): string | null {
  const dotGit = `${top}/.git`;
  try {
    if (statSync(dotGit).isDirectory()) return dotGit;
    const m = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, "utf8"));
    if (!m) return null;
    const gitDir = isAbsolute(m[1]!) ? m[1]! : resolve(top, m[1]!);
    // <common>/worktrees/<name>
    return basename(dirname(gitDir)) === "worktrees" ? dirname(dirname(gitDir)) : gitDir;
  } catch {
    return null;
  }
}

/** The names of directories that hold the worktrees of a repository called `name`. */
const worktreeHomes = (name: string): string[] => [
  `${name}-worktrees`,
  `${name}.worktrees`,
  `${name}_worktrees`,
  `${name}-wt`,
  `${name}.wt`,
];

/**
 * Whether `otherTop` is, or was, another checkout of `repo`.
 * A checkout that still exists must share the repository's `.git` directory.
 * A removed one cannot be asked. It is accepted when a session on record made it with `git worktree add` from this
 * repository, or where a worktree is put on purpose: under a `worktrees` directory inside the repository,
 * or in a directory named `<repository>-worktrees`.
 * A directory that merely starts with the repository's name, as `api-docs` does for `api`, is another project.
 */
function sameRepository(store: Store, repo: Repo, otherTop: string): boolean {
  const key = `${store.generation}\0${repo.commonDir}\0${otherTop}`;
  let sameRepoCache = sameRepoCaches.get(store);
  if (!sameRepoCache) sameRepoCaches.set(store, (sameRepoCache = new Map()));
  const cached = sameRepoCache.get(key);
  if (cached !== undefined) return cached;
  let ok: boolean;
  if (existsSync(otherTop)) {
    ok = commonDirOf(otherTop) === repo.commonDir;
  } else {
    const main = repo.commonDir.endsWith("/.git") ? dirname(repo.commonDir) : repo.top;
    const inside = [main, repo.top].some(
      (top) => otherTop.startsWith(`${top}/`) && /(^|\/)\.?worktrees\//.test(`${otherTop.slice(top.length + 1)}/`),
    );
    const tops = [...pathAliases(main), ...pathAliases(repo.top)];
    const made = pathAliases(otherTop)
      .flatMap((p) => recordedWorktrees(store).get(p) ?? [])
      .some((from) => tops.some((top) => from === top || from.startsWith(`${top}/`)));
    // `<name>-worktrees` holds this repository's worktrees only when it stands next to the main checkout.
    // Another repository of the same name, somewhere else on the disk, has one too.
    const home = dirname(otherTop);
    const parents = new Set(pathAliases(dirname(main)));
    const beside =
      pathAliases(dirname(home)).some((p) => parents.has(p)) && worktreeHomes(repoName(repo)).includes(basename(home));
    ok = made || inside || beside;
  }
  sameRepoCache.set(key, ok);
  return ok;
}

/** Edits made to the same file in another checkout of the same repository. `path` is resolved. */
export function siblingEdits(store: Store, repo: Repo, path: string, self: ReadonlySet<string>): EditMeta[] {
  const rel = relative(repo.top, path);
  if (rel === "" || rel.startsWith("..")) return [];
  const suffix = `/${rel}`;
  return store
    .metasByBase(basename(path), path)
    .filter(
      (e) =>
        !self.has(e.path) && e.path.endsWith(suffix) && sameRepository(store, repo, e.path.slice(0, -suffix.length)),
    );
}

/**
 * Makes whole lines of the hunks that were built from the strings of an Edit call.
 * Such a string may start or end in the middle of a line, so its first and its last added line may be parts of lines.
 * Where exactly one line of the file holds such a part, the part is replaced by that line.
 */
export function tighten(hunks: readonly Hunk[], texts: readonly string[]): Hunk[] {
  const whole = new Set(texts);
  const done = new Map<Hunk, Hunk>();
  return hunks.map((hunk) => {
    const known = done.get(hunk);
    if (known) return known;
    const lines = hunk.lines.slice();
    const plus = lines.flatMap((l, i) => (l[0] === "+" ? [i] : []));
    const first = plus[0];
    const last = plus.at(-1);
    for (const at of new Set([first, last])) {
      if (at === undefined) continue;
      const part = lines[at]!.slice(1);
      if (whole.has(part) || part.trim().length < 8) continue;
      // A string of one line may sit anywhere in its line. Of several lines, the first runs to the end of its line
      // and the last starts at the beginning of its line.
      const holds = (line: string): boolean =>
        first === last ? wholeWords(line, part) : at === first ? line.endsWith(part) : line.startsWith(part);
      const found = [...whole].filter(holds);
      if (found.length === 1) lines[at] = `+${found[0]}`;
    }
    const tight = { ...hunk, lines };
    done.set(hunk, tight);
    return tight;
  });
}

/** Whether `line` holds `part` with no word character running on at either end. */
function wholeWords(line: string, part: string): boolean {
  for (let at = line.indexOf(part); at >= 0; at = line.indexOf(part, at + 1)) {
    const before = line[at - 1];
    const after = line[at + part.length];
    const open = /^\w/.test(part) && before !== undefined && /\w/.test(before);
    const shut = /\w$/.test(part) && after !== undefined && /\w/.test(after);
    if (!open && !shut) return true;
  }
  return false;
}

/**
 * Moves a block of lines to where git shows it.
 * A block that ends with the same lines as the ones right above it, such as a new function put after another one's
 * `}` and blank line, can be cut out of the file in two ways, and an edit's own patch and git may each choose another.
 * Then git dates the last lines of the edit's block before the edit, and leaves as many lines of the same text open
 * right above the block. Those lines are the block's, and the ones at its end were there before.
 * The same holds the other way round, for a block that starts with the lines that follow it.
 * `dated` gives the time of the revision that holds a line, or null for a line that is in no revision yet.
 * `wrote` gives the time of an edit, or null for an edit whose block is not to be moved.
 */
export function slideToGit(
  texts: readonly string[],
  credit: Array<Credit | null>,
  dated: (line: number) => number | null,
  wrote: (edit: number) => number | null,
): void {
  for (let first = 0; first < credit.length;) {
    const edit = credit[first]?.edit;
    let last = first;
    while (edit !== undefined && credit[last + 1]?.edit === edit) last++;
    const ts = edit === undefined ? null : wrote(edit);
    if (ts !== null) {
      const older = (line: number): boolean => {
        const time = dated(line);
        return time !== null && time + SLACK_MS < ts;
      };
      const size = last - first + 1;
      const fits = (open: number, held: number): boolean =>
        open >= 0 &&
        open < credit.length &&
        credit[open] === null &&
        texts[open] === texts[held] &&
        !older(open) &&
        older(held);
      let up = 0;
      while (up < size && fits(first - 1 - up, last - up)) up++;
      for (let t = 0; t < up; t++) {
        credit[first - 1 - t] = credit[last - t]!;
        credit[last - t] = null;
      }
      let down = 0;
      while (up === 0 && down < size && fits(last + 1 + down, first + down)) down++;
      for (let t = 0; t < down; t++) {
        credit[last + 1 + t] = credit[first + t]!;
        credit[first + t] = null;
      }
    }
    first = last + 1;
  }
}

/** The lines that a patch adds, when a text is a patch. Its context lines were in the file before it. */
function addedByPatch(text: string): string {
  if (!/^@@ /m.test(text)) return text;
  return text
    .split("\n")
    .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
    .map((l) => l.slice(1))
    .join("\n");
}

/** A resumed session can repeat its parent's records under a second transcript. Keep the first. */
function dedupe<T extends EditMeta>(edits: T[]): T[] {
  const seen = new Set<string>();
  return edits.filter((e) => {
    const key = `${e.ts}|${e.path}|${e.kind}|${e.added}|${e.removed}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * A text with everything a quoting layer or a formatter could have changed taken out.
 * A script holds a line inside a string, so `\n` is a line break there and other backslashes are escapes.
 */
const essence = (s: string): string => norm(s.replace(/\\[ntr]/g, " ").replace(/\\/g, ""));

/** Text shorter than this, once reduced, could be in any script by chance. */
const SCRIPTED_MIN = 12;

/** Room for clock differences between a transcript, a revision and the file system. */
const SLACK_MS = 120_000;

/** What a script does when it writes a file. A script without any of these only reads. */
const WRITES =
  /\b(write_text|write_bytes|writeFile|writeFileSync|appendFile|appendFileSync|fileinput|truncate\()|shutil\.|os\.(replace|rename)|\.write(lines)?\(|open\([^)\n]*,\s*["'][wax+]|\bfile\s*=/;

/** Writing to the terminal is not writing a file. */
const TO_TERMINAL = /\b(sys|process)\.(stdout|stderr)\.write(lines)?\(/g;

const writes = (script: string): boolean => WRITES.test(script.replace(TO_TERMINAL, ""));

interface ScriptSource {
  /** Stands in for an edit, so that the line links to a session and a prompt like any other. */
  meta: EditMeta;
  text: string;
}

function hunkText(e: EditRow): string {
  return (
    e.content ?? (e.hunks ?? []).flatMap((h) => h.lines.filter((l) => l[0] !== "-").map((l) => l.slice(1))).join("\n")
  );
}

/** Whether `text` names the directory `dir` itself, and not a directory whose name only starts the same way. */
function namesDirectory(text: string, dir: string): boolean {
  for (let at = text.indexOf(dir); at >= 0; at = text.indexOf(dir, at + 1)) {
    const next = text[at + dir.length];
    if (next === undefined || !/[\w.-]/.test(next)) return true;
  }
  return false;
}

/** Whether `cwd` is inside this checkout, or inside another checkout of the same repository. */
function inCheckout(store: Store, repo: Repo, cwd: string): boolean {
  if (pathAliases(repo.top).some((top) => cwd === top || cwd.startsWith(`${top}/`))) return true;
  for (let dir = cwd; dir.length > 1; dir = dirname(dir)) {
    if (sameRepository(store, repo, dir)) return true;
  }
  return false;
}

/**
 * Whether a script or command worked on this checkout.
 * A file name alone is weak: every repository has a `package.json`.
 * The text must name the file by its full path or name the checkout's directory,
 * or the command must have run inside a checkout of this repository.
 */
function concerns(store: Store, repo: Repo | null, paths: readonly string[], text: string, command: CmdRow): boolean {
  if (paths.some((p) => text.includes(p))) return true;
  // The command's own directory, and every directory that a `cd` on its line took it to.
  const dirs = new Set<string>();
  if (command.cwd !== "") dirs.add(command.cwd);
  for (const segment of readCommand(command.command, command.cwd)) if (segment.dir !== null) dirs.add(segment.dir);
  if (!repo) return [...dirs].some((dir) => paths.some((p) => dirname(p) === dir || p.startsWith(`${dir}/`)));
  if (pathAliases(repo.top).some((top) => namesDirectory(text, top))) return true;
  return [...dirs].some((dir) => inCheckout(store, repo, dir));
}

/** What is known of the file that is asked about. */
interface Target {
  /** Whether a full path is this file, here or in another checkout of its repository. */
  is: (path: string) => boolean;
  /** Whether the file's own path ends with a relative one. */
  endsWith: (path: string) => boolean;
  /** Whether the file lies somewhere in a directory. */
  isUnder: (dir: string) => boolean;
}

/** A place in a script where it goes to another directory. `to` is null when the directory is not written out. */
interface Move {
  at: number;
  to: string | null;
}

/** A script that makes a temporary directory may write its files there, under any name. */
const MAKES_TEMP = /\b(mkdtemp|mktemp|tempfile|tmpdir|TemporaryDirectory|NamedTemporaryFile)\b/;

/** A script that goes to another directory writes a relative name there. The directory is known when it is written out. */
const CHANGES_DIR = /\bchdir\(\s*(?:(["'])(\/[^"'\n]*)\1\s*\))?/g;

/**
 * Whether a script that ran in `cwd` and names a file called `name` can mean this file.
 * A full path can only when it is one of this file's own. `src/script-path.ts` reads the path that the script builds.
 * A relative path is read from the directory that the script last went to, and from `cwd` before that. Where the script
 * goes to a directory that is not written out, as in `os.chdir(target)`, only a full path says which file is meant.
 * A script that never changes its directory may still be run for another one, so there the end of the path is enough.
 * A place where the name is joined to a temporary directory does not count: on the same line, as in
 * `open(os.path.join(tempfile.mkdtemp(), "tsconfig.json"), "w")`, or through a name that was given one, as in
 * `d = tempfile.mkdtemp()` and then `open(os.path.join(d, "tsconfig.json"), "w")`.
 */
function scriptCanMean(text: string, cwd: string, name: string, target: Target): boolean {
  const script = new ScriptText(text);
  const moves: Move[] = [...text.matchAll(CHANGES_DIR)]
    .filter((m) => script.code[m.index] !== " ")
    .map((m) => ({ at: m.index, to: m[2] ?? null }));
  const temps = new Set<string>();
  for (const line of text.split("\n")) {
    if (!MAKES_TEMP.test(line)) continue;
    const given =
      /^\s*(?:(?:const|let|var)\s+)?([A-Za-z_]\w*)\s*=(?!=)/.exec(line) ?? /\bas\s+([A-Za-z_]\w*)\s*:/.exec(line);
    if (given) temps.add(given[1]!);
  }
  const inTemp = (line: string): boolean =>
    MAKES_TEMP.test(line) || (temps.size > 0 && line.split(/\W+/).some((word) => temps.has(word)));

  let any = false;
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
    const end = at + name.length;
    if (end < text.length && /[\w-]/.test(text[end]!)) continue;
    let start = at;
    while (start > 0 && /[\w@.+\-/~$]/.test(text[start - 1]!)) start--;
    any = true;
    const line = text.slice(text.lastIndexOf("\n", at) + 1, (text.indexOf("\n", at) + 1 || text.length + 1) - 1);
    if (inTemp(line)) continue;
    const move = moves.findLast((m) => m.at < at);
    for (const { path, under } of script.pathsAt(start, end)) {
      if (under !== null) {
        if (target.isUnder(under) && target.endsWith(path)) return true;
      } else if (isAbsolute(path)) {
        if (target.is(resolve(path))) return true;
      } else if (move) {
        if (move.to !== null && target.is(resolve(move.to, path))) return true;
      } else if (target.endsWith(path) || (cwd !== "" && target.is(resolve(cwd, path)))) return true;
    }
  }
  // A script that gets the file's name as an argument does not hold it.
  return !any && moves.length === 0;
}

/** Programs that print their own arguments or their own input. */
const PRINTS = /^(?:(?:sudo|command)\s+)*(?:echo|printf|cat)(\s|$)/;

/**
 * The text that a command line can have put into this file: what each of its simple commands that can write the
 * file holds. Each simple command is looked at alone, so that `sed -i x other.ts && grep line this.ts` gives nothing,
 * and `sed -i x this.ts && grep line this.ts` gives the text of `sed` and not the line that `grep` looked for.
 * `scripts` holds the scratch files that the line may run or copy, by name.
 */
function writtenText(
  command: string,
  cwd: string,
  name: string,
  target: Target,
  scripts: ReadonlyMap<string, string>,
  depth = 0,
): string[] {
  const out: string[] = [];
  const isThisFile = (segment: Segment, word: string): boolean => {
    if (basename(word) !== name) return false;
    const full = resolveIn(segment.dir, word);
    return full !== null && target.is(full);
  };
  const segments = readCommand(command, cwd);
  for (const [at, segment] of segments.entries()) {
    const own = [segment.argv.join(" "), ...segment.bodies];
    // `cat > file`, `cat <<EOF >> file`, `… | tee file`
    const targets = [...segment.redirects];
    if (segment.argv[0] === "tee") targets.push(...segment.argv.slice(1).filter((w) => !w.startsWith("-")));
    if (targets.some((word) => isThisFile(segment, word))) {
      out.push(...own);
      // `echo "…" | tee file`: the text comes through the pipe, from a command that prints what it holds.
      for (let i = at; i > 0 && segments[i]!.piped; i--) {
        const feeder = segments[i - 1]!;
        if (PRINTS.test(feeder.plain)) out.push(feeder.argv.join(" "), ...feeder.bodies);
      }
      continue;
    }

    const kinds = segmentKinds(segment);
    if (kinds.includes("in-place edit") && segment.argv.some((word) => isThisFile(segment, word))) {
      out.push(...own);
      continue;
    }

    const named = [...scripts].filter(([script]) => segment.argv.some((word) => basename(word) === script));
    if (kinds.includes("script")) {
      const program = basename(
        segment.argv.find((w) => /^(?:.*\/)?(python3?|node|bun|ruby|deno|tsx|osascript|bash|sh|zsh)$/.test(w)) ?? "",
      );
      const inline = segment.argv.findIndex((w) => w === "-c" || w === "-e" || w === "--eval");
      const texts = [...segment.bodies, ...named.map(([, text]) => text)];
      if (inline >= 0 && segment.argv[inline + 1] !== undefined) texts.push(segment.argv[inline + 1]!);
      const writers = new Set<string>();
      for (const text of texts) {
        const shell = /^(bash|sh|zsh)$/.test(program);
        if (!shell && !scriptCanMean(text, segment.dir ?? "", name, target)) continue;
        // A shell script writes the way a command line does, and its paths are read the same way.
        const wrote = shell
          ? depth < 2
            ? writtenText(text, segment.dir ?? cwd, name, target, scripts, depth + 1)
            : []
          : writes(text)
            ? [text]
            : [];
        if (wrote.length === 0) continue;
        out.push(...wrote);
        writers.add(text);
      }
      if (writers.size > 0) {
        // `python3 scratch/apply.py scratch/new-lines.txt`: the script was given the other file to write from.
        // Only a script that holds this file's name is known to write this file with what it was given.
        if ([...writers].some((text) => text.includes(name))) {
          out.push(...named.map(([, text]) => text).filter((text) => !writers.has(text)));
        }
        continue;
      }
    }
    const copied = named.map(([, text]) => text);
    // `cp scratch/new.ts src/new.ts`: the text comes from a scratch file, and it goes into this file.
    if (named.length > 0 && /^(cp|mv|install|rsync)$/.test(basename(segment.argv[0] ?? ""))) {
      const to = segment.argv.at(-1) ?? "";
      const full = resolveIn(segment.dir, to);
      if (isThisFile(segment, to) || (full !== null && target.is(`${full}/${name}`))) {
        out.push(...copied);
        continue;
      }
    }
    // `git apply scratch/fix.patch`
    if (named.length > 0 && kinds.includes("git") && segment.argv.some((w) => w === "apply" || w === "am")) {
      out.push(...copied);
    }
  }
  return out;
}

const canWrite = (...args: Parameters<typeof writtenText>): boolean => writtenText(...args).length > 0;

/**
 * Credits lines that no Edit or Write wrote to a session that wrote them another way:
 * through a here-document, an inline script, or a patch script that it wrote to a scratch directory and ran.
 * The source must name the file, must be able to write into it, must concern this checkout,
 * must have run when the line could have been written, and must contain the line's text.
 */
function creditScripted(
  store: Store,
  repo: Repo | null,
  paths: readonly string[],
  lines: LineBlame[],
  until: number,
  window: (line: LineBlame) => [number, number],
): EditMeta[] {
  const open = lines.filter((l) => l.edit === null);
  if (open.length === 0) return [];
  const path = paths[0]!;
  const name = basename(path);
  const sources: ScriptSource[] = [];
  const sessionScripts = new Map<string, EditMeta[]>();
  const used = new Set<number>();
  // A file is not the script that wrote it, even when the whole project lives in a scratch directory.
  const self = new Set(paths);
  // A command that ran in another checkout of the repository wrote that checkout's copy of the file.
  // The text reached this copy through git, so the same place in a sibling checkout counts as this file.
  const rel = repo ? relative(repo.top, path) : "";
  const isOurs = (full: string): boolean =>
    self.has(full) ||
    (repo !== null &&
      rel !== "" &&
      !rel.startsWith("..") &&
      full.endsWith(`/${rel}`) &&
      sameRepository(store, repo, full.slice(0, -(rel.length + 1))));
  const target: Target = {
    is: isOurs,
    endsWith: (tail) => {
      const end = normalize(tail).replace(/^(?:\.\.\/)+/, "");
      return paths.some((p) => p.endsWith(`/${end}`));
    },
    isUnder: (dir) => pathAliases(resolve(dir)).some((d) => paths.some((p) => p.startsWith(`${d}/`))),
  };

  const standIn = (cmd: CmdRow, tool: string): EditMeta => ({
    id: -cmd.id,
    sourceId: cmd.sourceId,
    sessionId: cmd.sessionId,
    // A command that a subagent ran belongs to the subagent, like its edits.
    sub: store.prompt(cmd.sourceId, cmd.promptSeq)?.sub ?? null,
    ts: cmd.ts,
    path,
    kind: "update",
    tool,
    promptSeq: cmd.promptSeq,
    model: cmd.model,
    added: 0,
    removed: 0,
  });

  // The first command of a session that names a script after the script was written: the one that ran it.
  // A command is stamped when the model asks for it, and a write when it has finished. When one turn asks for both,
  // the command that runs the script is stamped a moment before the write that made it, so "after" has some room.
  const runners = new Map<string, CmdRow[]>();
  const runnerOf = (
    scriptName: string,
    text: string,
    sessionId: string,
    after: number,
    not = 0,
  ): CmdRow | undefined => {
    let named = runners.get(scriptName);
    if (!named) runners.set(scriptName, (named = store.writersMentioning(scriptName, until)));
    const script = new Map([[scriptName, text]]);
    // Newest first, so the last one that qualifies is the first run.
    return named
      .filter(
        (c) =>
          c.id !== not &&
          c.sessionId === sessionId &&
          c.ts > after - SLACK_MS &&
          canWrite(c.command, c.cwd, name, target, script),
      )
      .at(-1);
  };

  // A scratch file that a command names speaks for the command: it is what the command ran, copied, or read from.
  const scratchOf = (cmd: CmdRow): EditRow[] => {
    let scripts = sessionScripts.get(cmd.sessionId);
    if (!scripts) sessionScripts.set(cmd.sessionId, (scripts = store.scriptsOfSession(cmd.sessionId)));
    return store.withPayloads(
      scripts.filter((e) => e.ts <= cmd.ts + SLACK_MS && !self.has(e.path) && cmd.command.includes(basename(e.path))),
    );
  };
  const texts = (ran: readonly EditRow[]): Map<string, string> =>
    new Map(ran.map((e) => [basename(e.path), addedByPatch(hunkText(e))]));

  for (const cmd of store.writersMentioning(name, until)) {
    const ran = scratchOf(cmd);
    const byName = texts(ran);
    const text = [cmd.command, ...byName.values()].join("\n");
    // A file that the line itself fills through a redirect may be a patch script: `cat > scratch/fix.py <<EOF`.
    // Its text is what the line put into it, without the rest of the line.
    const made = new Map<string, string>();
    for (const { word } of writtenFiles(cmd.command, cmd.cwd)) {
      if (basename(word) === name || made.has(basename(word))) continue;
      made.set(
        basename(word),
        readCommand(cmd.command, cmd.cwd)
          .filter((s) => s.redirects.includes(word) || (s.argv[0] === "tee" && s.argv.includes(word)))
          .flatMap((s) => [s.argv.join(" "), ...s.bodies])
          .join("\n"),
      );
    }
    // The line may go on to run such a script, or a scratch file that an earlier Write made.
    const wrote = writtenText(cmd.command, cmd.cwd, name, target, new Map([...made, ...byName]));
    if (wrote.length > 0) {
      if (!concerns(store, repo, paths, text, cmd)) continue;
      for (const e of ran) used.add(e.id);
      // Only what the writing commands hold. A line that another command of the line searched for is not written.
      sources.push({ meta: standIn(cmd, "Bash"), text: [...new Set(wrote)].join("\n") });
      continue;
    }
    // The line only made the script. It counts when the same session went on to run it in a later command line,
    // and then the run is what wrote the lines.
    for (const [scriptName, script] of made) {
      const runner = runnerOf(scriptName, script, cmd.sessionId, cmd.ts, cmd.id);
      if (!runner || !concerns(store, repo, paths, `${runner.command}\n${text}`, runner)) continue;
      sources.push({ meta: standIn(runner, "script"), text: script });
      break;
    }
  }

  // A patch script often holds the file's name while the command that runs it does not: `python3 scratch/fix.py`.
  // Such a script counts only when the session went on to run it. A note that quotes the file wrote nothing.
  for (const e of store.scriptsMentioning(name, until)) {
    if (used.has(e.id) || self.has(e.path)) continue;
    const text = addedByPatch(hunkText(e));
    const runner = runnerOf(basename(e.path), text, e.sessionId, e.ts);
    if (!runner || !concerns(store, repo, paths, `${runner.command}\n${text}`, runner)) continue;
    // What the run wrote: the script's text, and that of a scratch file which the run gave to the script.
    const given = new Map([...texts(scratchOf(runner)), [basename(e.path), text]]);
    const wrote = writtenText(runner.command, runner.cwd, name, target, given);
    sources.push({ meta: standIn(runner, "script"), text: wrote.length > 0 ? [...new Set(wrote)].join("\n") : text });
  }
  sources.sort((a, b) => b.meta.ts - a.meta.ts);

  // How often the file holds each text.
  const inFile = new Map<string, number>();
  for (const l of lines) inFile.set(essence(l.text), (inFile.get(essence(l.text)) ?? 0) + 1);
  const times = (blob: string, part: string): number => {
    let n = 0;
    // The space that ends one copy may start the next.
    for (let at = blob.indexOf(part); at >= 0; at = blob.indexOf(part, at + part.length - 1)) n++;
    return n;
  };

  const credited: EditMeta[] = [];
  for (const source of sources) {
    const remaining = open.filter((l) => l.edit === null);
    if (remaining.length === 0) break;
    const blob = ` ${essence(source.text)} `;
    const wholeLines = new Set(source.text.split("\n").map(essence));
    const inWindow = (l: LineBlame): boolean => {
      const [from, to] = window(l);
      return source.meta.ts >= from && source.meta.ts <= to;
    };
    let any = false;
    for (const l of remaining) {
      const key = essence(l.text);
      if (key.length < SCRIPTED_MIN || !inWindow(l) || !blob.includes(` ${key} `)) continue;
      // A script that looks for a line and puts it back, as in `s.replace("a\n", "a\nb\n")`, holds the line once more
      // than the file does. Such a line was in the file before the script ran.
      if (times(blob, ` ${key} `) > (inFile.get(key) ?? 0)) continue;
      l.edit = source.meta;
      l.evidence = "scripted";
      any = true;
    }
    if (!any) continue;
    credited.push(source.meta);
    // A short line such as "}" proves nothing alone. It belongs to the source when it is a whole line of the source's
    // text and sits next to a line that the source wrote, or, if it is not trivial, next to a line of the same session.
    const fill = (l: LineBlame, neighbour: LineBlame | undefined): void => {
      if (l.edit !== null || !neighbour?.edit || !inWindow(l)) return;
      const key = essence(l.text);
      const sameSource = neighbour.edit === source.meta;
      const sameSession = neighbour.edit.sessionId === source.meta.sessionId;
      if (
        (sameSource && (key === "" || wholeLines.has(key))) ||
        (sameSession && key.length >= 4 && wholeLines.has(key))
      ) {
        l.edit = source.meta;
        l.evidence = "scripted";
      }
    };
    for (let i = 1; i < lines.length; i++) fill(lines[i]!, lines[i - 1]);
    for (let i = lines.length - 2; i >= 0; i--) fill(lines[i]!, lines[i + 1]);
  }
  return credited;
}

export function blameFile(store: Store, path: string, options: BlameOptions = {}): FileBlame {
  // git reports resolved paths, so the repository is asked about the resolved one.
  // The transcripts are asked about every spelling, because a session records the path it was given.
  let real = path;
  try {
    real = realpathSync(path);
  } catch {
    // The file is gone, or `content` stands in for it.
  }
  const paths = [...new Set([real, ...pathAliases(real), ...pathAliases(path)])];
  const repo = existsSync(dirname(real)) ? findRepo(dirname(real)) : null;
  const rel = repo ? relative(repo.top, real) : basename(real);

  let content = options.content;
  // Nothing that ran after the file was last written can have written it.
  let written = Infinity;
  if (content === undefined) {
    try {
      content = readFileSync(real, "utf8");
      written = statSync(real).mtimeMs + 5000;
    } catch {
      content = null;
    }
  }
  const binary = content !== null && content.slice(0, 8000).includes("\0");
  const texts = content === null || binary ? [] : splitLines(content);

  const until = options.until ?? Infinity;
  const own: Array<EditRow & { foreign: boolean }> = paths
    .flatMap((p) => store.editsForPath(p))
    .filter((e) => e.ts <= until)
    .map((e) => ({ ...e, foreign: false }));
  const siblings: Array<EditRow & { foreign: boolean }> = repo
    ? store
        .withPayloads(siblingEdits(store, repo, real, new Set(paths)).filter((e) => e.ts <= until))
        .map((e) => ({ ...e, foreign: true }))
    : [];
  const history = dedupe([...own, ...siblings]).sort((a, b) => a.ts - b.ts || a.id - b.id);

  const byId = new Map<number, EditMeta>();
  const foreignIds = new Set<number>();
  const events: ReplayEvent[] = [];
  // A Write over an existing file, recorded without a patch: the whole new text is known, and what changed is not.
  const rewrites: ReplayEvent[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const { hunks, content: wrote, foreign, loose, ...meta } = history[i]!;
    byId.set(meta.id, meta);
    if (foreign) foreignIds.add(meta.id);
    if (meta.kind === "update" && hunks === null && wrote !== null) {
      rewrites.push({ id: meta.id, kind: "create", hunks: null, content: wrote, foreign });
      continue;
    }
    events.push({
      id: meta.id,
      kind: meta.kind,
      hunks: loose && hunks ? tighten(hunks, texts) : hunks,
      content: wrote,
      foreign,
    });
  }
  // The edits of this path are the direct evidence. An edit of another checkout explains only what they leave open,
  // so a newer edit over there never takes a line from the edit that wrote it here.
  const credit = replay(
    texts,
    events.filter((e) => !e.foreign),
  );
  if (foreignIds.size > 0) {
    const withOthers = replay(texts, events);
    for (let i = 0; i < credit.length; i++) {
      const other = withOthers[i];
      if (credit[i] === null && other && foreignIds.has(other.edit)) credit[i] = other;
    }
  }
  const gitBlame = repo && !options.noGit && content !== null ? blame(repo, rel, options.rev) : null;
  if (gitBlame !== null) {
    slideToGit(
      texts,
      credit,
      (i) => {
        const sha = gitBlame.shas[i] ?? null;
        return sha === null ? null : (gitBlame.commits.get(sha)?.time ?? null);
      },
      (edit) => (foreignIds.has(edit) ? null : (byId.get(edit)?.ts ?? null)),
    );
  }
  // A Write over an existing file, recorded without a patch, holds every line that was there before it.
  // It is given a line only when no edit with a patch explains the line and the line is newer than the write's
  // starting point: git dates it after the write, or an older record of the whole file does not hold it.
  // A line that is in no revision yet, in a file with no older record, may have been typed before the write. It stays open.
  // A commit's own added lines (`until` is set) are new by definition.
  for (const rewrite of rewrites) {
    if (!credit.includes(null)) break;
    const wrote = byId.get(rewrite.id)!.ts;
    // Without git, the newest older record of the whole file says which lines were there before.
    const older = history.findLast((e) => !e.foreign && e.content !== null && e.ts < wrote && e.id !== rewrite.id);
    const before = older ? new Set(splitLines(older.content ?? "")) : null;
    const fromRewrite = replay(texts, [rewrite]);
    for (let i = 0; i < credit.length; i++) {
      if (credit[i] !== null || !fromRewrite[i]) continue;
      let isNew: boolean;
      if (gitBlame !== null) {
        const sha = gitBlame.shas[i] ?? null;
        isNew =
          sha === null
            ? before !== null && !before.has(texts[i]!)
            : (gitBlame.commits.get(sha)?.time ?? 0) + SLACK_MS >= wrote;
      } else {
        isNew = options.until !== undefined || (before !== null && !before.has(texts[i]!));
      }
      if (isNew) credit[i] = fromRewrite[i]!;
    }
  }

  const lines: LineBlame[] = texts.map((text, i) => ({
    n: i + 1,
    text,
    edit: credit[i] ? (byId.get(credit[i]!.edit) ?? null) : null,
    evidence: credit[i]?.evidence ?? null,
    sha: gitBlame ? (gitBlame.shas[i] ?? null) : null,
  }));

  // A line of a tracked file that is not in any revision yet was written after the file's last revision was recorded,
  // and a recorded line before its own revision. An untracked file's lines were written after the file was first
  // created, when that is on record.
  const recorded = gitBlame ? [...gitBlame.commits.values()].map((c) => c.time) : [];
  const created = history.find((e) => !e.foreign && e.kind === "create")?.ts;
  const floor = recorded.length > 0 ? Math.max(...recorded) - SLACK_MS : created !== undefined ? created - SLACK_MS : 0;
  const ceiling = Math.min(until, written);
  const scripted = options.noScripted
    ? []
    : creditScripted(store, repo, paths, lines, ceiling, (l) => {
        if (l.sha === null) return [floor, ceiling];
        return [0, Math.min(ceiling, (gitBlame?.commits.get(l.sha)?.time ?? Infinity) + SLACK_MS)];
      });

  return {
    path,
    repo,
    rel,
    exists: content !== null,
    tracked: gitBlame !== null,
    binary,
    lines,
    commits: gitBlame?.commits ?? new Map<string, CommitInfo>(),
    history: history.map(({ hunks: _h, content: _c, loose: _l, ...meta }) => meta),
    scripted,
  };
}
