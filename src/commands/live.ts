import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, relative } from "node:path";
import { answers, modelName, quote, quotePrompt } from "../authors.ts";
import type { Context } from "../context.ts";
import { findRepo, repoName, status } from "../git.ts";
import type { Repo } from "../git.ts";
import { updateIndex } from "../indexer.ts";
import { liveSessions } from "../live.ts";
import type { LiveSession } from "../live.ts";
import { isScratch } from "../store.ts";
import type { EditMeta, PromptRow } from "../store.ts";
import {
  LABELS,
  PALETTE,
  ago,
  bold,
  clock,
  columns,
  dim,
  fg,
  green,
  padEnd,
  plural,
  print,
  printJson,
  red,
  safe,
  scrub,
  truncate,
  yellow,
} from "../term.ts";

interface Row {
  session: LiveSession;
  label: string;
  colour: number;
  repo: Repo | null;
  model: string;
  prompt: string | null;
  /** The last prompt on record, which `prompt` is the text of. */
  asked: PromptRow | null;
  /** Recorded edits inside the window, oldest first. */
  edits: EditMeta[];
  active: number;
}

interface Contest {
  path: string;
  /** The path as shown: from the repository's name down, or from the home directory. */
  shown: string;
  /** Last edit of the file by each session, newest first. */
  by: Array<{ sessionId: string; ts: number; live: boolean }>;
  committed: boolean;
}

interface Snapshot {
  now: number;
  rows: Row[];
  contests: Contest[];
  shared: Array<{ where: string; rows: Row[] }>;
}

/**
 * The repository a directory belongs to.
 * A home directory kept under git, as a dotfiles repository is, is not the project of the sessions below it.
 */
function safeRepo(dir: string): Repo | null {
  const repo = dir !== "" && existsSync(dir) ? findRepo(dir) : null;
  return repo && repo.top === homedir() && dir !== repo.top ? null : repo;
}

function snapshot(ctx: Context, hours: number): Snapshot {
  const now = Date.now();
  const since = now - hours * 3_600_000;
  const sessions = liveSessions(ctx.roots, ctx.store, now);
  const rows: Row[] = sessions.map((session) => {
    const record = ctx.store.session(session.sessionId);
    const edits = ctx.store.metasForSession(session.sessionId).filter((e) => e.ts >= since);
    return {
      session,
      label: "?",
      colour: 0,
      repo: safeRepo(session.cwd),
      model: modelName(record?.model),
      asked: ctx.store.lastPrompt(session.sessionId) ?? null,
      prompt: ctx.store.lastPrompt(session.sessionId)?.text ?? record?.title ?? session.name,
      edits,
      active: Math.max(session.updatedAt, record?.lastTs ?? 0, edits.at(-1)?.ts ?? 0),
    };
  });
  rows.sort((a, b) => Number(a.session.status === "idle") - Number(b.session.status === "idle") || b.active - a.active);
  rows.forEach((r, i) => {
    r.label = i < LABELS.length ? LABELS[i]! : "*";
    r.colour = PALETTE[i % PALETTE.length]!;
  });
  const liveSet = new Set(rows.map((r) => r.session.sessionId));

  // A file is contested when two sessions edited it inside the window and one of them is still running.
  const byPath = new Map<string, Map<string, number>>();
  for (const e of ctx.store.metasSince(since)) {
    let m = byPath.get(e.path);
    if (!m) byPath.set(e.path, (m = new Map()));
    m.set(e.sessionId, Math.max(m.get(e.sessionId) ?? 0, e.ts));
  }
  const dirty = new Map<string, Set<string>>();
  const contests: Contest[] = [];
  for (const [path, sessionsOf] of byPath) {
    if (sessionsOf.size < 2 || ![...sessionsOf.keys()].some((id) => liveSet.has(id)) || !existsSync(path)) continue;
    const repo = safeRepo(dirname(path));
    // A scratch file is nobody's product. Two sessions that wrote the same one did not collide.
    if (!repo && isScratch(path)) continue;
    // git reports resolved paths, and the transcript may have recorded a link.
    let real = path;
    try {
      real = realpathSync(path);
    } catch {
      // Keep the recorded spelling.
    }
    let committed = false;
    if (repo) {
      let set = dirty.get(repo.top);
      if (!set) dirty.set(repo.top, (set = new Set(status(repo).map((s) => s.path))));
      committed = !set.has(relative(repo.top, real));
    }
    const home = homedir();
    contests.push({
      path,
      shown: repo
        ? `${repoName(repo)}/${relative(repo.top, real)}`
        : path.startsWith(`${home}/`)
          ? `~${path.slice(home.length)}`
          : path,
      by: [...sessionsOf]
        .map(([sessionId, ts]) => ({ sessionId, ts, live: liveSet.has(sessionId) }))
        .sort((a, b) => b.ts - a.ts),
      committed,
    });
  }
  contests.sort((a, b) => Number(a.committed) - Number(b.committed) || b.by[0]!.ts - a.by[0]!.ts);

  // Two sessions in one working tree see each other's half-finished files.
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const where = r.repo?.top ?? r.session.cwd;
    if (where === "") continue;
    const g = groups.get(where);
    if (g) g.push(r);
    else groups.set(where, [r]);
  }
  const shared = [...groups].filter(([, g]) => g.length > 1).map(([where, g]) => ({ where, rows: g }));
  return { now, rows, contests, shared };
}

function place(r: Row, home: string): string {
  if (r.repo) {
    const inside = relative(r.repo.top, r.session.cwd);
    return `${repoName(r.repo)}${inside && !inside.startsWith("..") ? `/${inside}` : ""} (${r.repo.branch})`;
  }
  return r.session.cwd.startsWith(home) ? `~${r.session.cwd.slice(home.length)}` : r.session.cwd;
}

function render(snap: Snapshot, hours: number): string {
  const cols = columns();
  const home = process.env.HOME ?? "";
  const out: string[] = [""];
  const open = snap.contests.filter((c) => !c.committed);
  const trouble = open.length + snap.shared.length;
  out.push(
    `  ${bold("jaguk live")}  ${dim(`${plural(snap.rows.length, "session")} running · ${clock(snap.now)}`)}` +
      (trouble > 0 ? `  ${yellow(`⚠ ${plural(trouble, "collision")}`)}` : `  ${green("no collisions")}`),
    "",
  );
  if (snap.rows.length === 0) out.push(`  ${dim("No Claude Code or Codex session is running.")}`);
  const byId = new Map(snap.rows.map((r) => [r.session.sessionId, r]));
  const tag = (sessionId: string): string => {
    const r = byId.get(sessionId);
    return r ? bold(fg(r.colour, r.label)) : dim(safe(sessionId.slice(0, 8)));
  };

  for (const r of snap.rows) {
    const glyph = r.session.status === "idle" ? dim("○") : r.session.status === "unknown" ? yellow("◌") : green("●");
    const what = safe(`${r.session.agent}${r.model ? ` ${r.model}` : ""}`);
    out.push(
      `  ${glyph} ${bold(fg(r.colour, r.label))}  ${padEnd(bold(truncate(place(r, home), 44)), 44)} ` +
        `${dim(`${what} · ${safe(r.session.sessionId.slice(0, 8))} · ${safe(r.session.status)} · ${ago(r.active, snap.now)}`)}`,
    );
    if (r.session.name && r.session.name !== r.prompt) out.push(`       ${truncate(r.session.name, cols - 10)}`);
    if (r.prompt)
      out.push(`       ${fg(r.colour, r.asked ? quotePrompt(r.asked, cols - 10) : quote(r.prompt, cols - 10))}`);
    if (r.edits.length > 0) {
      const files = new Map<string, number>();
      let added = 0;
      let removed = 0;
      for (const e of r.edits) {
        files.set(e.path, e.ts);
        added += e.added;
        removed += e.removed;
      }
      const base = r.repo?.top ?? r.session.cwd;
      // The project's own files first, newest first. Scratch files say less.
      const names = [...files]
        .sort((a, b) => Number(isScratch(a[0])) - Number(isScratch(b[0])) || b[1] - a[1])
        .slice(0, 4)
        .map(([p]) => (p.startsWith(`${base}/`) ? p.slice(base.length + 1) : p.slice(p.lastIndexOf("/") + 1)));
      const more = files.size > names.length ? `, +${files.size - names.length}` : "";
      out.push(
        `       ${dim(`${plural(files.size, "file")}`)} ${fg(78, `+${added}`)} ${fg(203, `−${removed}`)} ` +
          dim(`in ${hours}h: ${truncate(names.join(", ") + more, cols - 34)}`),
      );
    }
  }

  if (trouble > 0) out.push("");
  for (const g of snap.shared) {
    // A repository is named as it is in the rows above. A plain directory is shown from the home directory.
    const repo = g.rows[0]!.repo;
    const where = safe(
      repo
        ? `${repoName(repo)} (${repo.branch})`
        : g.where.startsWith(home)
          ? `~${g.where.slice(home.length)}`
          : g.where,
    );
    out.push(
      `  ${yellow("⚠")} ${g.rows.map((r) => bold(fg(r.colour, r.label))).join(dim(" and "))} ${dim("share one working tree:")} ${where}`,
    );
  }
  for (const c of open.slice(0, 12)) {
    const both = c.by.filter((b) => b.live).length > 1;
    const shown = safe(c.shown);
    const where = shown.length > cols - 6 ? `…${shown.slice(-(cols - 7))}` : shown;
    out.push(`  ${both ? red("⚠") : yellow("⚠")} ${bold(where)}`);
    out.push(
      `      ${c.by.map((b) => `${tag(b.sessionId)} ${dim(clock(b.ts).slice(0, 5))}`).join(dim("  ·  "))}  ${dim("not committed")}`,
    );
  }
  if (open.length > 12) out.push(`  ${dim(`… and ${plural(open.length - 12, "more contested file")}`)}`);
  const settled = snap.contests.length - open.length;
  if (settled > 0)
    out.push(
      "",
      `  ${dim(`${plural(settled, "file")} edited by more than one session in ${hours}h, already committed`)}`,
    );
  out.push("");
  return out.join("\n");
}

export async function liveCommand(
  ctx: Context,
  args: { hours: number; watch: boolean; json: boolean },
): Promise<number> {
  if (args.json) {
    const snap = snapshot(ctx, args.hours);
    printJson({
      at: new Date(snap.now).toISOString(),
      sessions: snap.rows.map((r) => ({
        label: r.label,
        session: r.session.sessionId,
        agent: r.session.agent,
        model: r.model || null,
        pid: r.session.pid,
        cwd: r.session.cwd,
        repository: r.repo?.top ?? null,
        branch: r.repo?.branch ?? null,
        status: r.session.status,
        name: r.session.name,
        lastPrompt: r.prompt,
        answers: answers(r.asked),
        lastActive: new Date(r.active).toISOString(),
        recentFiles: [...new Set(r.edits.map((e) => e.path))],
      })),
      sharedWorkingTrees: snap.shared.map((g) => ({
        path: g.where,
        sessions: g.rows.map((r) => r.session.sessionId),
      })),
      contestedFiles: snap.contests.map((c) => ({
        path: c.path,
        committed: c.committed,
        sessions: c.by.map((b) => ({ session: b.sessionId, lastEdit: new Date(b.ts).toISOString(), live: b.live })),
      })),
    });
    return 0;
  }
  if (!args.watch) {
    print(render(snapshot(ctx, args.hours), args.hours));
    return 0;
  }
  process.on("SIGINT", () => {
    process.stdout.write("\x1b[?25h\n");
    process.exit(0);
  });
  process.stdout.write("\x1b[?25l");
  for (;;) {
    updateIndex(ctx.store, ctx.roots);
    process.stdout.write(
      `\x1b[2J\x1b[H${scrub(render(snapshot(ctx, args.hours), args.hours))}\n  ${dim("ctrl-c to stop")}\n`,
    );
    await new Promise((r) => setTimeout(r, 2000));
  }
}
