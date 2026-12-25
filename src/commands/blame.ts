import { resolve } from "node:path";
import { blameFile } from "../attribute.ts";
import type { FileBlame } from "../attribute.ts";
import { Authors, HISTORY_COLOUR, UNKNOWN_COLOUR, authorJson, quote, renderAuthor, renderOther } from "../authors.ts";
import type { Context } from "../context.ts";
import { repoName } from "../git.ts";
import type { Evidence } from "../replay.ts";
import { bold, columns, dim, fg, padEnd, padStart, page, plural, red, stamp, truncate, yellow } from "../term.ts";

/** The mark beside a line's label. A line that only moved gets none: most lines of a busy file have moved. */
const MARK: Record<Evidence, string> = { exact: " ", shifted: " ", restyled: "≈", elsewhere: "↗", scripted: "$" };

export interface BlameArgs {
  file: string;
  range: [number, number] | null;
  json: boolean;
}

interface Tally {
  authors: Authors;
  unknown: number;
  history: number;
}

function tally(ctx: Context, fb: FileBlame): Tally {
  const authors = new Authors(ctx.store, ctx.liveIds);
  let unknown = 0;
  let history = 0;
  for (const l of fb.lines) {
    if (l.edit) authors.add(l.edit, l.evidence);
    else if (l.sha === null) unknown++;
    else history++;
  }
  return { authors, unknown, history };
}

function title(fb: FileBlame, detail: string): string {
  const where = fb.repo ? `${repoName(fb.repo)} (${fb.repo.branch})` : "not in a repository";
  return `  ${bold(fb.rel)}  ${dim(`${detail} · ${where}`)}`;
}

export function unknownText(fb: FileBlame): string {
  return fb.repo
    ? "an unknown hand: not committed, and nothing on record wrote it"
    : "no record: no session wrote these lines";
}

export async function blameCommand(ctx: Context, args: BlameArgs): Promise<number> {
  const path = resolve(args.file);
  const fb = blameFile(ctx.store, path);
  if (!fb.exists) {
    process.stderr.write(`jaguk: cannot read ${args.file}\n`);
    return 1;
  }
  if (fb.binary) {
    process.stderr.write(`jaguk: ${args.file} is a binary file\n`);
    return 1;
  }
  const { authors, unknown, history } = tally(ctx, fb);
  const list = authors.list();
  const [from, to] = args.range ?? [1, fb.lines.length];
  const shown = fb.lines.filter((l) => l.n >= from && l.n <= to);

  if (args.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          file: fb.path,
          repository: fb.repo?.top ?? null,
          tracked: fb.tracked,
          sessions: list.map(authorJson),
          unknown,
          history,
          lines: shown.map((l) => ({
            n: l.n,
            session: l.edit?.sessionId ?? null,
            evidence: l.evidence,
            edited: l.edit ? new Date(l.edit.ts).toISOString() : null,
            tool: l.edit?.tool ?? null,
            subagent: l.edit?.sub ?? null,
            commit: l.sha,
            text: l.text,
          })),
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

  const cols = columns();
  const total = fb.lines.length;
  const out: string[] = ["", title(fb, plural(total, "line")), ""];
  for (const a of list) out.push(...renderAuthor(a, total, cols));
  if (unknown > 0) out.push(renderOther("?", UNKNOWN_COLOUR, unknown, total, unknownText(fb)));
  if (history > 0) {
    out.push(
      renderOther("·", HISTORY_COLOUR, history, total, "git history only: committed, with no session on record"),
    );
  }
  out.push("");

  const numWidth = String(to).length;
  const fit = process.stdout.isTTY ? cols - numWidth - 16 : Infinity;
  const marks = new Set<string>();
  let dirty = false;
  for (const l of shown) {
    let label: string;
    if (l.edit) {
      const a = authors.get(l.edit.sessionId)!;
      const mark = MARK[l.evidence ?? "exact"];
      if (mark !== " ") marks.add(mark);
      label = bold(fg(a.colour, a.label)) + dim(mark);
    } else if (l.sha === null) {
      label = `${red("?")} `;
    } else {
      label = `${dim("·")} `;
    }
    const sha = l.sha ? dim(l.sha.slice(0, 7)) : "       ";
    if (l.sha === null) dirty = true;
    const rule = l.sha === null ? yellow("┃") : dim("│");
    const code = l.text.replace(/\t/g, "    ");
    out.push(
      `  ${dim(padStart(String(l.n), numWidth))} ${label} ${sha} ${rule} ${fit === Infinity ? code : truncate(code, fit)}`,
    );
  }

  const key: string[] = [];
  if (marks.has("≈")) key.push("≈ reformatted since");
  if (marks.has("↗")) key.push("↗ written in another checkout");
  if (marks.has("$")) key.push("$ written by a script or shell command the session ran");
  if (dirty) key.push(`${yellow("┃")} not committed`);
  if (key.length > 0) out.push("", `  ${dim(key.join("   "))}`);
  out.push("");
  await page(out.join("\n"));
  return 0;
}

export async function whoCommand(ctx: Context, args: { file: string; json: boolean }): Promise<number> {
  const path = resolve(args.file);
  const fb = blameFile(ctx.store, path);
  const alive = new Map<number, number>();
  const authors = new Authors(ctx.store, ctx.liveIds);
  for (const l of fb.lines) {
    if (!l.edit) continue;
    alive.set(l.edit.id, (alive.get(l.edit.id) ?? 0) + 1);
    authors.add(l.edit, l.evidence);
  }
  // A script or command that was credited with lines is listed among the edits, in time order.
  const scripted = new Set(fb.scripted.map((e) => e.id));
  const events = [...fb.history, ...fb.scripted.map((e) => ({ ...e, foreign: false }))].sort((a, b) => a.ts - b.ts);
  for (const e of events) authors.add(e, null, 0);
  const list = authors.list();

  if (args.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          file: fb.path,
          exists: fb.exists,
          sessions: list.map(authorJson),
          edits: events.map((e) => ({
            at: new Date(e.ts).toISOString(),
            session: e.sessionId,
            subagent: e.sub,
            tool: e.tool,
            kind: scripted.has(e.id) ? "scripted" : e.kind,
            added: e.added,
            removed: e.removed,
            alive: alive.get(e.id) ?? 0,
            path: e.path,
            prompt: ctx.store.prompt(e.sourceId, e.promptSeq)?.text ?? null,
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
  if (events.length === 0) {
    out.push(
      title(fb, "no recorded edits"),
      "",
      `  ${dim("No Claude Code or Codex session on this machine has a record of writing this file.")}`,
      "",
    );
    process.stdout.write(`${out.join("\n")}\n`);
    return 0;
  }
  out.push(
    title(
      fb,
      `${plural(events.length, "recorded edit")} by ${plural(list.length, "session")}${fb.exists ? "" : " · file is gone"}`,
    ),
    "",
  );
  for (const e of events) {
    const a = authors.get(e.sessionId)!;
    const left = alive.get(e.id) ?? 0;
    const prompt = ctx.store.prompt(e.sourceId, e.promptSeq);
    const viaScript = scripted.has(e.id);
    const head =
      `  ${dim(stamp(e.ts))}  ${bold(fg(a.colour, a.label))}${dim(e.foreign ? "↗" : viaScript ? "$" : " ")} ` +
      `${padEnd(e.kind === "delete" ? "delete" : e.tool, 11)} ` +
      (viaScript
        ? " ".repeat(13)
        : `${fg(78, padStart(`+${e.added}`, 5))} ${fg(203, padStart(`−${e.removed}`, 5))}  `) +
      (fb.exists ? padEnd(left > 0 ? fg(a.colour, `${left} alive`) : dim("0 alive"), 11) : "");
    const room = cols - 58;
    out.push(head + (prompt && room > 12 ? ` ${dim(quote(prompt.text, room))}` : ""));
  }
  out.push("");
  for (const a of list) out.push(...renderAuthor(a, fb.lines.length, cols, { prompts: 2 }));
  const key: string[] = [];
  if (fb.history.some((e) => e.foreign)) key.push("↗ made in another checkout of this file");
  if (scripted.size > 0) key.push("$ a script or shell command the session ran");
  if (key.length > 0) out.push("", `  ${dim(key.join("   "))}`);
  out.push("");
  await page(out.join("\n"));
  return 0;
}
