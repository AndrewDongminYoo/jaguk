import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { blameFile, pathAliases } from "../attribute.ts";
import { Authors, UNKNOWN_COLOUR, authorJson, renderAuthor, renderOther } from "../authors.ts";
import type { Author } from "../authors.ts";
import type { Context } from "../context.ts";
import { findRepo, numstat, repoName, status } from "../git.ts";
import type { EditMeta } from "../store.ts";
import { excerpt, suspectsNear } from "../suspects.ts";
import type { Suspect } from "../suspects.ts";
import {
  bar,
  bold,
  clock,
  columns,
  dim,
  fg,
  padEnd,
  padStart,
  page,
  plural,
  red,
  stamp,
  truncate,
  width,
} from "../term.ts";
import type { Segment } from "../term.ts";

const MAX_FILES = 400;
const MAX_BYTES = 2 << 20;

interface FileReport {
  code: string;
  path: string;
  added: number;
  removed: number;
  /** Why the file was not examined, when it was not. */
  skipped: string | null;
  /** Uncommitted lines by session. */
  bySession: Map<string, number>;
  /** Uncommitted lines that no recorded edit wrote. */
  unknown: number[];
  /** The newest recorded edit of the file by any session. */
  lastEdit: EditMeta | null;
  mtime: number;
  /** True when the newest write to the file is a recorded edit. */
  lastWriteRecorded: boolean;
  suspects: Suspect[];
}

/** Compresses [3, 4, 5, 9] to "3-5, 9". */
export function ranges(numbers: number[], limit = 6): string {
  const parts: string[] = [];
  for (let i = 0; i < numbers.length;) {
    let j = i;
    while (j + 1 < numbers.length && numbers[j + 1] === numbers[j]! + 1) j++;
    parts.push(i === j ? String(numbers[i]) : `${numbers[i]}-${numbers[j]}`);
    i = j + 1;
  }
  return parts.length > limit
    ? `${parts.slice(0, limit).join(", ")} and ${parts.length - limit} more`
    : parts.join(", ");
}

/** Shortens a path from the left, where it says the least. */
function tail(path: string, max: number): string {
  if (width(path) <= max) return path;
  let out = path;
  while (width(out) > max - 1 && out.includes("/")) out = out.slice(out.indexOf("/") + 1);
  return width(out) > max - 1 ? truncate(out, max) : `…${out}`;
}

export async function statusCommand(ctx: Context, args: { dir: string; json: boolean }): Promise<number> {
  const dir = resolve(args.dir);
  const repo = existsSync(dir) ? findRepo(statSync(dir).isDirectory() ? dir : join(dir, "..")) : null;
  if (!repo) {
    process.stderr.write(
      `jaguk: ${args.dir} is not inside a git repository. Try \`jaguk blame <file>\` or \`jaguk live\`.\n`,
    );
    return 1;
  }
  const entries = status(repo);
  const stats = numstat(repo);
  const authors = new Authors(ctx.store, ctx.liveIds);
  const reports: FileReport[] = [];

  for (const entry of entries.slice(0, MAX_FILES)) {
    const path = join(repo.top, entry.path);
    const stat = stats.get(entry.path);
    const report: FileReport = {
      code: entry.code,
      path: entry.path,
      added: stat?.added ?? 0,
      removed: stat?.removed ?? 0,
      skipped: null,
      bySession: new Map(),
      unknown: [],
      lastEdit: null,
      mtime: 0,
      lastWriteRecorded: false,
      suspects: [],
    };
    reports.push(report);

    let size = -1;
    try {
      const st = statSync(path);
      if (st.isDirectory()) {
        report.skipped = "a directory";
        continue;
      }
      size = st.size;
      report.mtime = Math.floor(st.mtimeMs);
    } catch {
      // Deleted: there is no text to examine, but the last recorded edit says who had it last.
      report.lastEdit =
        pathAliases(path)
          .flatMap((p) => ctx.store.metasForPath(p))
          .sort((a, b) => a.ts - b.ts)
          .at(-1) ?? null;
      if (report.lastEdit) authors.add(report.lastEdit, null, 0);
      continue;
    }
    if (size > MAX_BYTES) {
      report.skipped = "a large file";
      continue;
    }
    // git has nothing to say about an untracked file, so it is not asked.
    const fb = blameFile(ctx.store, path, { noGit: entry.code === "??" });
    if (fb.binary) {
      report.skipped = "a binary file";
      continue;
    }
    report.lastEdit = fb.history.filter((e) => !e.foreign).at(-1) ?? null;
    report.lastWriteRecorded = fb.history.some((e) => !e.foreign && Math.abs(e.ts - report.mtime) <= 3000);
    if (!fb.tracked) report.added = fb.lines.length;
    for (const l of fb.lines) {
      if (l.sha !== null) continue;
      if (l.edit) {
        authors.add(l.edit, l.evidence);
        report.bySession.set(l.edit.sessionId, (report.bySession.get(l.edit.sessionId) ?? 0) + 1);
      } else {
        report.unknown.push(l.n);
      }
    }
    if (report.unknown.length > 0 && !report.lastWriteRecorded) {
      report.suspects = suspectsNear(ctx.store, path, repo.top, report.mtime);
    }
  }

  const list = authors.list();
  const unknownTotal = reports.reduce((n, r) => n + r.unknown.length, 0);
  const total = list.reduce((n, a) => n + a.lines, 0) + unknownTotal;

  if (args.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          repository: repo.top,
          branch: repo.branch,
          changed: entries.length,
          uncommittedLines: total,
          unknownLines: unknownTotal,
          sessions: list.map(authorJson),
          files: reports.map((r) => ({
            path: r.path,
            status: r.code.trim(),
            added: r.added,
            removed: r.removed,
            skipped: r.skipped,
            sessions: Object.fromEntries(r.bySession),
            unknown: r.unknown,
            lastRecordedEdit: r.lastEdit
              ? { session: r.lastEdit.sessionId, at: new Date(r.lastEdit.ts).toISOString() }
              : null,
            lastWrite: r.mtime ? new Date(r.mtime).toISOString() : null,
            lastWriteRecorded: r.lastWriteRecorded,
            suspects: r.suspects.map((s) => ({
              session: s.sessionId,
              at: new Date(s.ts).toISOString(),
              kind: s.kind,
              command: s.command,
            })),
          })),
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

  const cols = columns();
  const out: string[] = [""];
  const name = `${repoName(repo)} (${repo.branch})`;
  if (entries.length === 0) {
    out.push(`  ${bold(name)}  ${dim("nothing uncommitted: every line here is in a commit. Try `jaguk log`.")}`, "");
    process.stdout.write(`${out.join("\n")}\n`);
    return 0;
  }
  const added = reports.reduce((n, r) => n + r.added, 0);
  const removed = reports.reduce((n, r) => n + r.removed, 0);
  out.push(
    `  ${bold(name)}  ${dim(`${plural(entries.length, "changed file")} · `)}${fg(78, `+${added}`)} ${fg(203, `−${removed}`)}` +
      dim(` · ${plural(total, "uncommitted line")}`),
    "",
  );
  for (const a of list) out.push(...renderAuthor(a, total, cols));
  if (unknownTotal > 0) {
    out.push(
      renderOther("?", UNKNOWN_COLOUR, unknownTotal, total, "an unknown hand: nothing on record wrote these lines"),
    );
  }
  if (list.length === 0 && unknownTotal === 0) out.push(`  ${dim("No uncommitted text to attribute.")}`);
  out.push("");

  const pathCols = Math.max(16, Math.min(Math.max(...reports.map((r) => width(r.path))), cols - 58));
  for (const r of reports) {
    const counts =
      `${r.added > 0 ? fg(78, padStart(`+${r.added}`, 6)) : " ".repeat(6)} ` +
      `${r.removed > 0 ? fg(203, padStart(`−${r.removed}`, 6)) : " ".repeat(6)}`;
    let detail: string;
    if (r.skipped) {
      detail = dim(`not examined: ${r.skipped}`);
    } else if (r.bySession.size === 0 && r.unknown.length === 0) {
      const last = r.lastEdit ? authors.get(r.lastEdit.sessionId) : undefined;
      const gone = r.code.includes("D") && r.mtime === 0;
      detail = last
        ? dim(`${gone ? "deleted; " : ""}last recorded edit by `) +
          bold(fg(last.colour, last.label)) +
          dim(`, ${stamp(r.lastEdit!.ts)}`)
        : dim(gone ? "deleted; no session on record" : "no added lines");
    } else {
      const segments: Segment[] = [];
      const parts: string[] = [];
      for (const [sessionId, n] of [...r.bySession].sort((x, y) => y[1] - x[1])) {
        const a = authors.get(sessionId) as Author;
        segments.push({ n, colour: a.colour });
        parts.push(`${bold(fg(a.colour, a.label))} ${n}`);
      }
      if (r.unknown.length > 0) {
        segments.push({ n: r.unknown.length, colour: UNKNOWN_COLOUR });
        parts.push(`${red("?")} ${r.unknown.length}`);
      }
      detail = `${padEnd(bar(segments, 12), 12)}  ${parts.join(dim(" · "))}`;
    }
    out.push(`  ${dim(padEnd(r.code, 2))} ${padEnd(tail(r.path, pathCols), pathCols)} ${counts}  ${detail}`);
  }
  if (entries.length > MAX_FILES) out.push(`  ${dim(`… and ${entries.length - MAX_FILES} more files, not examined`)}`);

  const strangers = reports.filter((r) => r.unknown.length > 0);
  if (strangers.length > 0) {
    out.push(
      "",
      `  ${bold(red("?"))} ${bold("unknown hand")}  ${dim("uncommitted lines that no Edit, Write or script on record wrote")}`,
    );
    for (const r of strangers.slice(0, 8)) {
      out.push(`    ${tail(r.path, cols - 30)}${dim(`:${ranges(r.unknown)}`)}`);
      if (r.lastWriteRecorded) {
        out.push(
          `      ${dim(`the file's last write is a recorded edit (${stamp(r.mtime)}), so these lines are older than that`)}`,
        );
        continue;
      }
      out.push(
        `      ${dim(`last written ${stamp(r.mtime)}:${clock(r.mtime).slice(6)}, and no Edit or Write ran then`)}`,
      );
      if (r.suspects.length === 0) {
        out.push(`      ${dim("no session ran a command near that time: a person, an editor or a hook")}`);
        continue;
      }
      for (const s of r.suspects) {
        const a = authors.get(s.sessionId);
        const who = a ? bold(fg(a.colour, a.label)) : dim(s.sessionId.slice(0, 8));
        const kind = s.kind ? dim(` ← ${s.kind}`) : "";
        out.push(
          `      ${dim(clock(s.ts))}  ${who}  ${truncate(excerpt(s.command, r.path.slice(r.path.lastIndexOf("/") + 1)), cols - 44)}${kind}`,
        );
      }
    }
    if (strangers.length > 8) out.push(`    ${dim(`… and ${plural(strangers.length - 8, "more file")}`)}`);
  }
  out.push("");
  await page(out.join("\n"));
  return 0;
}
