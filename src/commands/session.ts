import { answers, modelName, quotePrompt } from "../authors.ts";
import type { Context } from "../context.ts";
import { isScratch } from "../store.ts";
import type { PromptRow } from "../store.ts";
import {
  bold,
  columns,
  dim,
  fg,
  green,
  padEnd,
  padStart,
  page,
  plural,
  print,
  printJson,
  safe,
  stamp,
  tilde,
  truncate,
} from "../term.ts";

interface Turn {
  prompt: PromptRow | null;
  subagent: string | null;
  first: number;
  files: Map<string, { edits: number; added: number; removed: number; created: boolean }>;
  /** Shell commands that can write files, counted by kind. A session that edits through the shell shows up here. */
  writers: Map<string, number>;
}

export async function sessionCommand(ctx: Context, args: { id: string; json: boolean }): Promise<number> {
  const matches = ctx.store.sessionsByPrefix(args.id);
  if (matches.length === 0) {
    process.stderr.write(`jaguk: no session starts with ${args.id}\n`);
    return 1;
  }
  if (matches.length > 1) {
    process.stderr.write(`jaguk: ${args.id} matches ${matches.length} sessions:\n`);
    for (const s of matches) process.stderr.write(`  ${safe(s.id)}  ${stamp(s.lastTs)}  ${safe(s.cwd ?? "")}\n`);
    return 1;
  }
  const session = matches[0]!;
  const edits = ctx.store.metasForSession(session.id);
  const prompts = ctx.store.promptsForSession(session.id);

  // Every prompt is a turn, in the order it was given. Edits join the turn of the prompt that was current.
  const turns = new Map<string, Turn>();
  for (const p of prompts) {
    turns.set(`${p.sourceId}:${p.seq}`, {
      prompt: p,
      subagent: p.sub,
      first: p.ts,
      files: new Map(),
      writers: new Map(),
    });
  }
  for (const e of edits) {
    const key = `${e.sourceId}:${e.promptSeq}`;
    let turn = turns.get(key);
    if (!turn) {
      turn = {
        prompt: ctx.store.prompt(e.sourceId, e.promptSeq) ?? null,
        subagent: e.sub,
        first: e.ts,
        files: new Map(),
        writers: new Map(),
      };
      turns.set(key, turn);
    }
    if (e.sub) turn.subagent = e.sub;
    const f = turn.files.get(e.path) ?? { edits: 0, added: 0, removed: 0, created: false };
    f.edits += 1;
    f.added += e.added;
    f.removed += e.removed;
    if (e.kind === "create") f.created = true;
    turn.files.set(e.path, f);
  }
  for (const c of ctx.store.writersOfSession(session.id)) {
    const turn = turns.get(`${c.sourceId}:${c.promptSeq}`);
    if (turn && c.kind) turn.writers.set(c.kind, (turn.writers.get(c.kind) ?? 0) + 1);
  }
  const ordered = [...turns.values()].sort((a, b) => a.first - b.first);
  const paths = new Set(edits.map((e) => e.path));
  const added = edits.reduce((n, e) => n + e.added, 0);
  const removed = edits.reduce((n, e) => n + e.removed, 0);
  const live = ctx.liveIds.has(session.id);

  if (args.json) {
    printJson({
      session: session.id,
      agent: session.agent,
      model: session.model,
      cwd: session.cwd,
      branch: session.branch,
      title: session.title,
      live,
      first: new Date(session.firstTs).toISOString(),
      last: new Date(session.lastTs).toISOString(),
      edits: edits.length,
      files: paths.size,
      added,
      removed,
      turns: ordered.map((t) => ({
        at: new Date(t.first).toISOString(),
        prompt: t.prompt?.text ?? null,
        answers: answers(t.prompt),
        subagent: t.subagent,
        files: [...t.files].map(([path, f]) => ({ path, ...f })),
        writerCommands: Object.fromEntries(t.writers),
      })),
    });
    return 0;
  }

  const cols = columns();
  const base = session.cwd ?? "";
  const short = (p: string): string =>
    base && p.startsWith(`${base}/`)
      ? p.slice(base.length + 1)
      : isScratch(p)
        ? `scratch/${p.slice(p.lastIndexOf("/") + 1)}`
        : p;
  const out: string[] = [
    "",
    `  ${bold(`${session.agent} ${modelName(session.model)}`.trim())} ${dim("·")} ${safe(session.id)}${live ? `  ${green("● live")}` : ""}`,
    `  ${dim(safe(`${session.cwd ? tilde(session.cwd) : "unknown directory"}${session.branch ? ` (${session.branch})` : ""}`))}`,
    `  ${dim(`${stamp(session.firstTs)} → ${stamp(session.lastTs)} · ${plural(edits.length, "edit")} in ${plural(paths.size, "file")} ·`)} ` +
      `${fg(78, `+${added}`)} ${fg(203, `−${removed}`)}`,
    "",
  ];
  for (const t of ordered) {
    const who = t.subagent ? dim(`subagent ${safe(t.subagent)}  `) : "";
    const text = t.prompt
      ? quotePrompt(t.prompt, cols - 18 - (t.subagent ? t.subagent.length + 11 : 0))
      : dim("(before the first prompt on record)");
    out.push(`  ${dim(stamp(t.first))}  ${who}${t.files.size > 0 ? text : dim(text)}`);
    const files = [...t.files].sort((a, b) => b[1].added + b[1].removed - (a[1].added + a[1].removed));
    for (const [path, f] of files.slice(0, 8)) {
      const times = f.edits > 1 ? dim(` ×${f.edits}`) : "";
      out.push(
        `                ${f.created ? fg(78, "new") : dim("mod")} ${padEnd(truncate(short(path), cols - 44), Math.min(cols - 44, 52))} ` +
          `${fg(78, padStart(`+${f.added}`, 5))} ${fg(203, padStart(`−${f.removed}`, 5))}${times}`,
      );
    }
    if (files.length > 8) out.push(`                ${dim(`… and ${plural(files.length - 8, "more file")}`)}`);
    if (t.writers.size > 0) {
      const kinds = [...t.writers].sort((a, b) => b[1] - a[1]).map(([kind, n]) => `${n} ${kind}`);
      const count = [...t.writers.values()].reduce((a, b) => a + b, 0);
      out.push(`                ${dim(`${plural(count, "shell command")} that can write files: ${kinds.join(", ")}`)}`);
    }
  }
  out.push("");
  await page(out.join("\n"));
  return 0;
}
