import { isAnswer } from "./answers.ts";
import type { Evidence } from "./replay.ts";
import type { EditMeta, PromptRow, SessionRow, Store } from "./store.ts";
import {
  LABELS,
  PALETTE,
  bar,
  bold,
  dim,
  fg,
  green,
  oneLine,
  padStart,
  plural,
  safe,
  stamp,
  truncate,
  width,
} from "./term.ts";

/** One session, and how much of the text in question it wrote. */
export interface Author {
  sessionId: string;
  label: string;
  colour: number;
  session: SessionRow | undefined;
  lines: number;
  evidence: Record<Evidence, number>;
  subagents: Map<string, number>;
  models: Set<string>;
  firstTs: number;
  lastTs: number;
  prompts: Map<string, { prompt: PromptRow; lines: number }>;
  live: boolean;
}

export const UNKNOWN_COLOUR = 203;
export const HISTORY_COLOUR = 240;

export class Authors {
  private readonly bySession = new Map<string, Author>();
  private readonly store: Store;
  private readonly live: ReadonlySet<string>;
  private ordered: Author[] | null = null;

  constructor(store: Store, live: ReadonlySet<string> = new Set()) {
    this.store = store;
    this.live = live;
  }

  /** Counts `n` lines written by `edit`. With `n` of 0 the session is listed without lines. */
  add(edit: EditMeta, evidence: Evidence | null, n = 1): Author {
    let a = this.bySession.get(edit.sessionId);
    if (!a) {
      a = {
        sessionId: edit.sessionId,
        label: "?",
        colour: 0,
        session: this.store.session(edit.sessionId),
        lines: 0,
        evidence: { exact: 0, shifted: 0, restyled: 0, elsewhere: 0, scripted: 0 },
        subagents: new Map(),
        models: new Set(),
        firstTs: edit.ts,
        lastTs: edit.ts,
        prompts: new Map(),
        live: this.live.has(edit.sessionId),
      };
      this.bySession.set(edit.sessionId, a);
      this.ordered = null;
    }
    a.lines += n;
    if (evidence) a.evidence[evidence] += n;
    if (edit.sub) a.subagents.set(edit.sub, (a.subagents.get(edit.sub) ?? 0) + n);
    if (edit.model) a.models.add(edit.model);
    if (edit.ts < a.firstTs) a.firstTs = edit.ts;
    if (edit.ts > a.lastTs) a.lastTs = edit.ts;
    // A subagent works from a brief that the session wrote. The prompt behind its lines is what the person asked.
    const prompt = edit.sub
      ? (this.store.askedBefore(edit.sessionId, edit.ts) ?? this.store.prompt(edit.sourceId, edit.promptSeq))
      : this.store.prompt(edit.sourceId, edit.promptSeq);
    if (prompt) {
      const key = `${prompt.sourceId}:${prompt.seq}`;
      const known = a.prompts.get(key);
      if (known) known.lines += n;
      else a.prompts.set(key, { prompt, lines: n });
    }
    return a;
  }

  /** Authors by lines written, most first. Labels and colours are fixed on the first call. */
  list(): Author[] {
    if (this.ordered) return this.ordered;
    const all = [...this.bySession.values()].sort((a, b) => b.lines - a.lines || a.firstTs - b.firstTs);
    all.forEach((a, i) => {
      a.label = i < LABELS.length ? LABELS[i]! : "*";
      a.colour = PALETTE[i % PALETTE.length]!;
    });
    this.ordered = all;
    return all;
  }

  get(sessionId: string): Author | undefined {
    this.list();
    return this.bySession.get(sessionId);
  }
}

export function modelName(model: string | null | undefined): string {
  if (!model) return "";
  return safe(model.replace(/^claude-/, ""));
}

export function sessionLine(a: Author): string {
  const agent = a.session?.agent ?? "claude";
  const model = modelName([...a.models][0] ?? a.session?.model);
  const when =
    stamp(a.firstTs) +
    (a.lastTs - a.firstTs > 60_000 ? ` → ${stamp(a.lastTs).slice(a.lastTs - a.firstTs < 86_400_000 ? 7 : 0)}` : "");
  const parts = [agent + (model ? ` ${model}` : ""), safe(a.sessionId.slice(0, 8)), when];
  return parts.join(dim(" · ")) + (a.live ? `  ${green("● live")}` : "");
}

const QUOTE_OPEN = "“";
const QUOTE_CLOSE = "”";

export function quote(text: string, max: number): string {
  return `${QUOTE_OPEN}${truncate(oneLine(text), Math.max(8, max - 2))}${QUOTE_CLOSE}`;
}

/** What the agent had asked, when a prompt is only an answer to it. */
export const answers = (prompt: PromptRow | null | undefined): string | null =>
  prompt?.said && isAnswer(prompt.text, prompt.said) ? prompt.said : null;

/** A prompt in quotes. An answer such as "yes" is followed by what it answers: `“yes” ← “Shall I …?”`. */
export function quotePrompt(prompt: PromptRow, max: number): string {
  const said = answers(prompt);
  const text = quote(prompt.text, max);
  const room = max - width(text) - 3;
  return said !== null && room >= 16 ? `${text} ← ${quote(said, room)}` : text;
}

/**
 * The legend block for one author: label, share bar, session, and the prompts that led to the lines.
 * `total` is the number of lines the shares are measured against.
 */
export function renderAuthor(a: Author, total: number, cols: number, options: { prompts?: number } = {}): string[] {
  const out: string[] = [];
  const share = total > 0 ? Math.round((a.lines / total) * 100) : 0;
  const cells = Math.max(1, Math.round((a.lines / Math.max(total, 1)) * 24));
  const head =
    `  ${bold(fg(a.colour, a.label))} ` +
    `${bar([{ n: 1, colour: a.colour }], a.lines > 0 ? cells : 0)}${" ".repeat(Math.max(0, 24 - (a.lines > 0 ? cells : 0)))} ` +
    `${padStart(plural(a.lines, "line"), 10)} ${dim(padStart(`${share}%`, 4))}  ${sessionLine(a)}`;
  out.push(head);

  const weak: string[] = [];
  if (a.evidence.restyled > 0) weak.push(`${a.evidence.restyled} reformatted since`);
  if (a.evidence.elsewhere > 0) weak.push(`${a.evidence.elsewhere} written in another checkout`);
  if (a.evidence.scripted > 0) weak.push(`${a.evidence.scripted} written through a script or shell command`);
  const subs = [...a.subagents].sort((x, y) => y[1] - x[1]).map(([name, n]) => `${n} by subagent ${safe(name)}`);
  const notes = [...subs, ...weak];
  if (notes.length > 0) out.push(`      ${dim(notes.join(", "))}`);

  const prompts = [...a.prompts.values()].sort((x, y) => y.lines - x.lines || x.prompt.ts - y.prompt.ts);
  const limit = options.prompts ?? 3;
  for (const { prompt, lines } of prompts.slice(0, limit)) {
    const count = a.prompts.size > 1 || lines !== a.lines ? `${dim(padStart(String(lines), 5))} ` : "      ";
    out.push(`${count}${dim("↳")} ${fg(a.colour, quotePrompt(prompt, cols - 12))}`);
  }
  if (prompts.length > limit) out.push(`        ${dim(`and ${plural(prompts.length - limit, "more prompt")}`)}`);
  if (prompts.length === 0 && a.session?.title) out.push(`      ${dim("↳")} ${dim(quote(a.session.title, cols - 12))}`);
  return out;
}

/** A legend line for a category that is not a session. */
export function renderOther(mark: string, colour: number, lines: number, total: number, text: string): string {
  const share = total > 0 ? Math.round((lines / total) * 100) : 0;
  const cells = Math.max(1, Math.round((lines / Math.max(total, 1)) * 24));
  return (
    `  ${bold(fg(colour, mark))} ${bar([{ n: 1, colour }], cells)}${" ".repeat(Math.max(0, 24 - cells))} ` +
    `${padStart(plural(lines, "line"), 10)} ${dim(padStart(`${share}%`, 4))}  ${dim(text)}`
  );
}

export interface AuthorJson {
  label: string;
  session: string;
  agent: string;
  model: string | null;
  cwd: string | null;
  title: string | null;
  live: boolean;
  lines: number;
  evidence: Record<Evidence, number>;
  first: string;
  last: string;
  /** `answers` is what the agent had asked, when the prompt is only a short answer to it. */
  prompts: Array<{ at: string; lines: number; text: string; answers: string | null }>;
}

export function authorJson(a: Author): AuthorJson {
  return {
    label: a.label,
    session: a.sessionId,
    agent: a.session?.agent ?? "claude",
    model: [...a.models][0] ?? a.session?.model ?? null,
    cwd: a.session?.cwd ?? null,
    title: a.session?.title ?? null,
    live: a.live,
    lines: a.lines,
    evidence: a.evidence,
    first: new Date(a.firstTs).toISOString(),
    last: new Date(a.lastTs).toISOString(),
    prompts: [...a.prompts.values()]
      .sort((x, y) => y.lines - x.lines)
      .map(({ prompt, lines }) => ({
        at: new Date(prompt.ts).toISOString(),
        lines,
        text: prompt.text,
        answers: answers(prompt),
      })),
  };
}
