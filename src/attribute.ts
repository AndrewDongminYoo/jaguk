import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { blame, findRepo, repoName } from "./git.ts";
import type { CommitInfo, Repo } from "./git.ts";
import { splitLines } from "./patch.ts";
import { replay } from "./replay.ts";
import type { Evidence, ReplayEvent } from "./replay.ts";
import type { EditMeta, EditRow, Store } from "./store.ts";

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

const sameRepoCache = new Map<string, boolean>();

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

/**
 * Whether `otherTop` is, or was, another checkout of `repo`.
 * A checkout that still exists must share the repository's `.git` directory.
 * A removed one cannot be asked, so it is accepted by where it was: inside the repository,
 * or in a directory named after it, which is where worktrees are usually put.
 */
function sameRepository(repo: Repo, otherTop: string): boolean {
  const key = `${repo.commonDir}\0${otherTop}`;
  const cached = sameRepoCache.get(key);
  if (cached !== undefined) return cached;
  let ok: boolean;
  if (existsSync(otherTop)) {
    ok = commonDirOf(otherTop) === repo.commonDir;
  } else {
    const name = repoName(repo);
    const main = repo.commonDir.endsWith("/.git") ? dirname(repo.commonDir) : repo.top;
    ok =
      otherTop.startsWith(`${main}/`) ||
      otherTop.startsWith(`${repo.top}/`) ||
      basename(otherTop).startsWith(name) ||
      basename(dirname(otherTop)).startsWith(name);
  }
  sameRepoCache.set(key, ok);
  return ok;
}

/** Edits made to the same file in another checkout of the same repository. */
export function siblingEdits(store: Store, repo: Repo, path: string): EditMeta[] {
  const rel = relative(repo.top, path);
  if (rel === "" || rel.startsWith("..")) return [];
  const suffix = `/${rel}`;
  const self = new Set(pathAliases(path));
  return store
    .metasByBase(basename(path), path)
    .filter(
      (e) => !self.has(e.path) && e.path.endsWith(suffix) && sameRepository(repo, e.path.slice(0, -suffix.length)),
    );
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

/** A line's text with everything a quoting layer or a formatter could have changed taken out. */
const essence = (s: string): string => s.replace(/[\s,;()'"`\\]+/g, "");

/** Text shorter than this, once reduced, could be in any script by chance. */
const SCRIPTED_MIN = 12;

/** Room for clock differences between a transcript, a revision and the file system. */
const SLACK_MS = 120_000;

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

/**
 * Whether a script or command plausibly worked on this checkout.
 * A file name alone is weak: every repository has a `package.json`.
 * The text must name the file by its full path or name the checkout, or the command must have run inside the checkout
 * or inside a directory named after the repository, as a worktree is.
 */
function concerns(repo: Repo | null, path: string, text: string, cwd: string | null): boolean {
  const paths = pathAliases(path);
  if (paths.some((p) => text.includes(p))) return true;
  if (!repo) return cwd !== null && cwd !== "" && paths.some((p) => dirname(p) === cwd || p.startsWith(`${cwd}/`));
  const tops = pathAliases(repo.top);
  if (tops.some((top) => text.includes(top))) return true;
  if (!cwd) return false;
  return tops.some((top) => cwd === top || cwd.startsWith(`${top}/`)) || cwd.includes(`/${repoName(repo)}`);
}

/**
 * Credits lines that no Edit or Write wrote to a session that wrote them another way:
 * through a here-document, an inline script, or a patch script that it wrote to a scratch directory and ran.
 * The source must name the file, must concern this checkout, must have run when the line could have been written,
 * and must contain the line's text.
 */
function creditScripted(
  store: Store,
  repo: Repo | null,
  path: string,
  lines: LineBlame[],
  until: number,
  window: (line: LineBlame) => [number, number],
): EditMeta[] {
  const open = lines.filter((l) => l.edit === null);
  if (open.length === 0) return [];
  const name = basename(path);
  const sources: ScriptSource[] = [];
  const sessionScripts = new Map<string, EditMeta[]>();
  const used = new Set<number>();
  // A file is not the script that wrote it, even when the whole project lives in a scratch directory.
  const self = new Set(pathAliases(path));

  for (const cmd of store.writersMentioning(name, until)) {
    let scripts = sessionScripts.get(cmd.sessionId);
    if (!scripts) sessionScripts.set(cmd.sessionId, (scripts = store.scriptsOfSession(cmd.sessionId)));
    // A script that the command runs speaks for the command.
    const ran = scripts.filter((e) => e.ts <= cmd.ts && !self.has(e.path) && cmd.command.includes(basename(e.path)));
    for (const e of ran) used.add(e.id);
    const text = [cmd.command, ...store.withPayloads(ran).map(hunkText)].join("\n");
    if (!concerns(repo, path, text, cmd.cwd)) continue;
    sources.push({
      meta: {
        id: -cmd.id,
        sourceId: cmd.sourceId,
        sessionId: cmd.sessionId,
        sub: null,
        ts: cmd.ts,
        path,
        kind: "update",
        tool: "Bash",
        promptSeq: cmd.promptSeq,
        model: cmd.model,
        added: 0,
        removed: 0,
      },
      text,
    });
  }
  for (const e of store.scriptsMentioning(name, until)) {
    if (used.has(e.id) || self.has(e.path)) continue;
    const text = hunkText(e);
    if (!concerns(repo, path, text, store.session(e.sessionId)?.cwd ?? null)) continue;
    const { hunks: _hunks, content: _content, ...meta } = e;
    sources.push({ meta: { ...meta, tool: "script" }, text });
  }
  sources.sort((a, b) => b.meta.ts - a.meta.ts);

  const credited: EditMeta[] = [];
  for (const source of sources) {
    const remaining = open.filter((l) => l.edit === null);
    if (remaining.length === 0) break;
    const blob = essence(source.text);
    const inWindow = (l: LineBlame): boolean => {
      const [from, to] = window(l);
      return source.meta.ts >= from && source.meta.ts <= to;
    };
    let any = false;
    for (const l of remaining) {
      const key = essence(l.text);
      if (key.length < SCRIPTED_MIN || !inWindow(l) || !blob.includes(key)) continue;
      l.edit = source.meta;
      l.evidence = "scripted";
      any = true;
    }
    if (!any) continue;
    credited.push(source.meta);
    // A short line such as "}" proves nothing alone. Next to a line that this source wrote it belongs to the source,
    // and so does a short line of the source's text next to any line that the same session wrote.
    const fill = (l: LineBlame, neighbour: LineBlame | undefined): void => {
      if (l.edit !== null || !neighbour?.edit || !inWindow(l)) return;
      const key = essence(l.text);
      const sameSource = neighbour.edit === source.meta;
      const sameSession = neighbour.edit.sessionId === source.meta.sessionId;
      if (
        (sameSource && (key === "" || blob.includes(key))) ||
        (sameSession && key.length >= 4 && blob.includes(key))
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
  const repo = existsSync(dirname(path)) ? findRepo(dirname(path)) : null;
  const rel = repo ? relative(repo.top, path) : basename(path);

  let content = options.content;
  // Nothing that ran after the file was last written can have written it.
  let written = Infinity;
  if (content === undefined) {
    try {
      content = readFileSync(path, "utf8");
      written = statSync(path).mtimeMs + 5000;
    } catch {
      content = null;
    }
  }
  const binary = content !== null && content.slice(0, 8000).includes("\0");
  const texts = content === null || binary ? [] : splitLines(content);

  const until = options.until ?? Infinity;
  const own: Array<EditRow & { foreign: boolean }> = pathAliases(path)
    .flatMap((p) => store.editsForPath(p))
    .filter((e) => e.ts <= until)
    .map((e) => ({ ...e, foreign: false }));
  const siblings: Array<EditRow & { foreign: boolean }> = repo
    ? store
        .withPayloads(siblingEdits(store, repo, path).filter((e) => e.ts <= until))
        .map((e) => ({ ...e, foreign: true }))
    : [];
  const history = dedupe([...own, ...siblings]).sort((a, b) => a.ts - b.ts || a.id - b.id);

  const byId = new Map<number, EditMeta>();
  const events: ReplayEvent[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const { hunks, content: written, foreign, ...meta } = history[i]!;
    byId.set(meta.id, meta);
    events.push({ id: meta.id, kind: meta.kind, hunks, content: written, foreign });
  }
  const credit = replay(texts, events);

  const gitBlame = repo && !options.noGit && content !== null ? blame(repo, rel, options.rev) : null;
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
  const scripted = creditScripted(store, repo, path, lines, ceiling, (l) => {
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
    history: history.map(({ hunks: _h, content: _c, ...meta }) => meta),
    scripted,
  };
}
