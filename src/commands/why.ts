import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { blameFile } from "../attribute.ts";
import { Authors, HISTORY_COLOUR, authorJson, renderAuthor, renderOther } from "../authors.ts";
import type { Context } from "../context.ts";
import { addedLines, commitInfo, findRepo, log, repoName, show } from "../git.ts";
import type { CommitInfo, Repo } from "../git.ts";
import { bar, bold, columns, dim, fg, padEnd, padStart, page, plural, stamp, truncate, width } from "../term.ts";
import type { Segment } from "../term.ts";

/** Files that a tool writes. Their lines are counted, not examined. */
const GENERATED =
  /(^|\/)(bun\.lockb?|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Podfile\.lock|pubspec\.lock|Cargo\.lock|Gemfile\.lock|composer\.lock|poetry\.lock|uv\.lock)$|\.(g|freezed|gr|mocks)\.dart$|\.min\.(js|css)$|\.pbxproj$|\.snap$/;

/** A commit is made after its edits, but clocks and amended commits leave a little room. */
const AFTER_COMMIT_MS = 120_000;

interface CommitFile {
  path: string;
  added: number;
  generated: boolean;
  bySession: Map<string, number>;
  /** Added lines that no recorded edit wrote. */
  none: number;
}

interface CommitReport {
  commit: CommitInfo;
  files: CommitFile[];
  examined: number;
  none: number;
  generated: number;
}

function examine(ctx: Context, repo: Repo, commit: CommitInfo, authors: Authors): CommitReport {
  const report: CommitReport = { commit, files: [], examined: 0, none: 0, generated: 0 };
  for (const [path, numbers] of addedLines(repo, commit.sha)) {
    const file: CommitFile = {
      path,
      added: numbers.length,
      generated: GENERATED.test(path),
      bySession: new Map(),
      none: 0,
    };
    report.files.push(file);
    if (file.generated) {
      report.generated += numbers.length;
      continue;
    }
    const content = show(repo, `${commit.sha}:${path}`);
    if (content === null) {
      file.none = numbers.length;
    } else {
      const fb = blameFile(ctx.store, join(repo.top, path), {
        content,
        until: commit.time + AFTER_COMMIT_MS,
        noGit: true,
      });
      for (const n of numbers) {
        const line = fb.lines[n - 1];
        if (line?.edit) {
          authors.add(line.edit, line.evidence);
          file.bySession.set(line.edit.sessionId, (file.bySession.get(line.edit.sessionId) ?? 0) + 1);
        } else {
          file.none++;
        }
      }
    }
    report.examined += numbers.length;
    report.none += file.none;
  }
  return report;
}

function openRepo(dir: string): Repo | null {
  const path = resolve(dir);
  if (!existsSync(path)) return null;
  return findRepo(statSync(path).isDirectory() ? path : join(path, ".."));
}

const NONE_TEXT = "no session on record: typed by hand, written by a tool, or older than the index";

function reportJson(r: CommitReport): object {
  return {
    commit: r.commit.sha,
    subject: r.commit.subject,
    author: r.commit.author,
    at: new Date(r.commit.time).toISOString(),
    addedLines: r.examined + r.generated,
    noSession: r.none,
    generated: r.generated,
    files: r.files.map((f) => ({
      path: f.path,
      added: f.added,
      generated: f.generated,
      sessions: Object.fromEntries(f.bySession),
      noSession: f.none,
    })),
  };
}

export async function whyCommand(ctx: Context, args: { rev: string; dir: string; json: boolean }): Promise<number> {
  const repo = openRepo(args.dir);
  if (!repo) {
    process.stderr.write("jaguk: not inside a git repository\n");
    return 1;
  }
  const commit = commitInfo(repo, args.rev);
  if (!commit) {
    process.stderr.write(`jaguk: ${args.rev} is not a commit here\n`);
    return 1;
  }
  const authors = new Authors(ctx.store, ctx.liveIds);
  const report = examine(ctx, repo, commit, authors);
  const list = authors.list();

  if (args.json) {
    process.stdout.write(`${JSON.stringify({ ...reportJson(report), sessions: list.map(authorJson) }, null, 2)}\n`);
    return 0;
  }

  const cols = columns();
  const out: string[] = [
    "",
    `  ${fg(220, commit.sha.slice(0, 7))}  ${bold(truncate(commit.subject, cols - 14))}`,
    `  ${dim(`${commit.author} · ${stamp(commit.time)} · +${report.examined + report.generated} lines in ${plural(report.files.length, "file")}`)}`,
    "",
  ];
  for (const a of list) out.push(...renderAuthor(a, report.examined, cols));
  if (report.none > 0) out.push(renderOther("·", HISTORY_COLOUR, report.none, report.examined, NONE_TEXT));
  if (report.generated > 0) {
    out.push(
      `  ${dim(`  ${plural(report.generated, "more line")} in lock files and generated files, counted but not examined`)}`,
    );
  }
  if (report.files.length === 0) out.push(`  ${dim("This commit added no lines.")}`);
  out.push("");

  const pathCols = Math.max(12, Math.min(Math.max(0, ...report.files.map((f) => width(f.path))), cols - 50));
  for (const f of report.files) {
    let detail: string;
    if (f.generated) detail = dim("generated");
    else {
      const segments: Segment[] = [];
      const parts: string[] = [];
      for (const [sessionId, n] of [...f.bySession].sort((x, y) => y[1] - x[1])) {
        const a = authors.get(sessionId)!;
        segments.push({ n, colour: a.colour });
        parts.push(`${bold(fg(a.colour, a.label))} ${n}`);
      }
      if (f.none > 0) {
        segments.push({ n: f.none, colour: HISTORY_COLOUR });
        parts.push(dim(`· ${f.none}`));
      }
      detail = `${padEnd(bar(segments, 12), 12)}  ${parts.join(dim(" · "))}`;
    }
    const path = width(f.path) > pathCols ? `…${f.path.slice(-(pathCols - 1))}` : f.path;
    out.push(`  ${padEnd(path, pathCols)} ${fg(78, padStart(`+${f.added}`, 6))}  ${detail}`);
  }
  out.push("");
  await page(out.join("\n"));
  return 0;
}

export async function logCommand(
  ctx: Context,
  args: { rev: string; dir: string; count: number; json: boolean },
): Promise<number> {
  const repo = openRepo(args.dir);
  if (!repo) {
    process.stderr.write("jaguk: not inside a git repository\n");
    return 1;
  }
  const commits = log(repo, args.count, args.rev);
  if (commits.length === 0) {
    process.stderr.write(`jaguk: no commits at ${args.rev}\n`);
    return 1;
  }
  const authors = new Authors(ctx.store, ctx.liveIds);
  const reports = commits.map((c) => examine(ctx, repo, c, authors));
  const list = authors.list();

  if (args.json) {
    process.stdout.write(
      `${JSON.stringify({ repository: repo.top, commits: reports.map(reportJson), sessions: list.map(authorJson) }, null, 2)}\n`,
    );
    return 0;
  }

  const cols = columns();
  const out: string[] = [
    "",
    `  ${bold(`${repoName(repo)} (${repo.branch})`)}  ${dim(`${plural(commits.length, "commit")} · whose lines each one added`)}`,
    "",
  ];
  for (const r of reports) {
    const segments: Segment[] = [];
    const parts: string[] = [];
    const sessions = new Map<string, number>();
    for (const f of r.files) for (const [id, n] of f.bySession) sessions.set(id, (sessions.get(id) ?? 0) + n);
    for (const [id, n] of [...sessions].sort((x, y) => y[1] - x[1])) {
      const a = authors.get(id)!;
      segments.push({ n, colour: a.colour });
      if (parts.length < 3) parts.push(`${bold(fg(a.colour, a.label))} ${Math.round((n / r.examined) * 100)}%`);
    }
    if (r.none > 0) segments.push({ n: r.none, colour: HISTORY_COLOUR });
    const share = r.examined === 0 ? dim("no lines") : parts.length > 0 ? parts.join(" ") : dim("no session");
    out.push(
      `  ${fg(220, r.commit.sha.slice(0, 7))} ${dim(stamp(r.commit.time))}  ${padEnd(bar(segments, 12), 12)} ` +
        `${padStart(`+${r.examined + r.generated}`, 6)}  ${padEnd(share, 16)} ${truncate(r.commit.subject, Math.max(16, cols - 68))}`,
    );
  }
  out.push("");
  const total = reports.reduce((n, r) => n + r.examined, 0);
  const none = reports.reduce((n, r) => n + r.none, 0);
  for (const a of list) out.push(...renderAuthor(a, total, cols, { prompts: 2 }));
  if (none > 0) out.push(renderOther("·", HISTORY_COLOUR, none, total, NONE_TEXT));
  out.push("");
  await page(out.join("\n"));
  return 0;
}
