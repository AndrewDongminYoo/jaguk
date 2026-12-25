import { spawnSync } from "node:child_process";
import { dirname } from "node:path";

export interface Repo {
  /** Top of this checkout. */
  top: string;
  /** The `.git` directory that every worktree of the repository shares. */
  commonDir: string;
  branch: string;
}

export interface CommitInfo {
  sha: string;
  time: number;
  author: string;
  subject: string;
}

const MAX_BUFFER = 256 << 20;

/** Runs git and returns its stdout, or null when git fails. */
export function git(cwd: string, args: string[], input?: string): string | null {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: MAX_BUFFER, input });
  if (r.status !== 0 || typeof r.stdout !== "string") return null;
  return r.stdout;
}

const repoCache = new Map<string, Repo | null>();

/** The repository that contains `dir`, or null. */
export function findRepo(dir: string): Repo | null {
  const cached = repoCache.get(dir);
  if (cached !== undefined) return cached;
  const out = git(dir, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]);
  let repo: Repo | null = null;
  if (out !== null) {
    const [top, commonDir] = out.trimEnd().split("\n");
    if (top && commonDir) {
      // `symbolic-ref` also names the branch of a repository that has no commit yet.
      const branch =
        git(dir, ["symbolic-ref", "--short", "-q", "HEAD"])?.trim() ||
        git(dir, ["rev-parse", "--short", "HEAD"])?.trim() ||
        "HEAD";
      repo = { top, commonDir, branch };
    }
  }
  repoCache.set(dir, repo);
  return repo;
}

/** The main checkout's directory name, which worktrees are usually named after. */
export function repoName(repo: Repo): string {
  const main = repo.commonDir.endsWith("/.git") ? dirname(repo.commonDir) : repo.top;
  return main.slice(main.lastIndexOf("/") + 1);
}

export interface StatusEntry {
  /** Two status letters, as `git status --porcelain` prints them. */
  code: string;
  /** Path relative to the top of the checkout. */
  path: string;
}

export function status(repo: Repo): StatusEntry[] {
  const out = git(repo.top, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (out === null) return [];
  const parts = out.split("\0");
  const entries: StatusEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.length < 4) continue;
    const code = part.slice(0, 2);
    entries.push({ code, path: part.slice(3) });
    // A rename or copy is followed by the path it came from, whichever of the two columns reports it.
    if (/[RC]/.test(code)) i++;
  }
  return entries;
}

export interface GitBlame {
  /** For each line, the commit that last changed it, or null when the line is not committed. */
  shas: Array<string | null>;
  commits: Map<string, CommitInfo>;
}

const ZERO = "0".repeat(40);

/** `git blame` of the working tree file, or of `rev:path` when `rev` is given. Null when the file is not tracked. */
export function blame(repo: Repo, rel: string, rev?: string): GitBlame | null {
  const out = git(repo.top, ["blame", "--porcelain", ...(rev ? [rev] : []), "--", rel]);
  if (out === null) return null;
  const shas: Array<string | null> = [];
  const commits = new Map<string, CommitInfo>();
  let current: CommitInfo | null = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("\t")) {
      shas.push(current && current.sha !== ZERO ? current.sha : null);
      continue;
    }
    const header = /^([0-9a-f]{40}) \d+ \d+/.exec(line);
    if (header) {
      const sha = header[1]!;
      current = commits.get(sha) ?? { sha, time: 0, author: "", subject: "" };
      if (sha !== ZERO) commits.set(sha, current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith("author ")) current.author = line.slice(7);
    // The committer time is when the revision took its present form; the author time survives an amend.
    else if (line.startsWith("committer-time ")) current.time = Number(line.slice(15)) * 1000;
    else if (line.startsWith("summary ")) current.subject = line.slice(8);
  }
  return { shas, commits };
}

export function show(repo: Repo, spec: string): string | null {
  return git(repo.top, ["show", spec]);
}

export function commitInfo(repo: Repo, rev: string): CommitInfo | null {
  const out = git(repo.top, ["show", "-s", "--format=%H%x00%ct%x00%an%x00%s", rev, "--"]);
  if (out === null) return null;
  const [sha, time, author, subject] = out.trimEnd().split("\0");
  if (!sha) return null;
  return { sha, time: Number(time) * 1000, author: author ?? "", subject: subject ?? "" };
}

export function log(repo: Repo, count: number, rev = "HEAD"): CommitInfo[] {
  const out = git(repo.top, ["log", `-n${count}`, "--no-merges", "--format=%H%x00%ct%x00%an%x00%s", rev, "--"]);
  if (out === null) return [];
  return out
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => {
      const [sha, time, author, subject] = l.split("\0");
      return { sha: sha!, time: Number(time) * 1000, author: author ?? "", subject: subject ?? "" };
    });
}

/** The lines a commit added, by path: 1-based line numbers in the commit's version of each file. */
export function addedLines(repo: Repo, rev: string): Map<string, number[]> {
  const out = git(repo.top, [
    "-c",
    "core.quotePath=false",
    "show",
    "--format=",
    "--unified=0",
    "--no-color",
    "--no-ext-diff",
    "-M",
    rev,
    "--",
  ]);
  const files = new Map<string, number[]>();
  if (out === null) return files;
  let lines: number[] | null = null;
  let inHunks = false;
  for (const line of out.split("\n")) {
    // A file's headers come before its first hunk. Inside the hunks, a removed line that reads "-- x" and an added
    // line that reads "++ y" look like headers and are not.
    if (line.startsWith("diff --git ")) inHunks = false;
    else if (line.startsWith("@@ ")) inHunks = true;
    const header = !inHunks && line.startsWith("+++ ");
    if (header) {
      lines = null;
      if (line.startsWith("+++ b/")) {
        lines = [];
        // git puts a tab after a name that has a space in it.
        files.set(line.slice(6).replace(/\t$/, ""), lines);
      }
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && lines) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      for (let n = 0; n < count; n++) lines.push(start + n);
    }
  }
  for (const [path, list] of files) if (list.length === 0) files.delete(path);
  return files;
}

/** Added and removed line counts of the working tree against HEAD, by path. */
export function numstat(repo: Repo): Map<string, { added: number; removed: number }> {
  const out = git(repo.top, ["diff", "--numstat", "-z", "HEAD", "--"]);
  const stats = new Map<string, { added: number; removed: number }>();
  if (out === null) return stats;
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(parts[i]!);
    if (!m) continue;
    let path = m[3]!;
    // A rename prints an empty path here, then the old and the new path.
    if (path === "") {
      path = parts[i + 2] ?? "";
      i += 2;
    }
    stats.set(path, { added: Number(m[1]) || 0, removed: Number(m[2]) || 0 });
  }
  return stats;
}
