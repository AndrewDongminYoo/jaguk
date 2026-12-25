import { lcsPairs } from "./diff.ts";
import { splitLines } from "./patch.ts";
import type { EditKind, Hunk } from "./types.ts";

/**
 * How sure the link between a line and an edit is.
 * - exact: the edit wrote this text at this line.
 * - shifted: the edit wrote this text; other changes moved it.
 * - restyled: the edit wrote this line; only its whitespace changed since, as a formatter does.
 * - elsewhere: the edit wrote this text into another checkout of the same file, such as a worktree.
 * - scripted: no Edit or Write wrote the line, but its text is in a script or shell command that the session ran
 *   and that names this file. `replay` never gives this one; see `attribute.ts`.
 */
export type Evidence = "exact" | "shifted" | "restyled" | "elsewhere" | "scripted";

export interface Credit {
  edit: number;
  evidence: Evidence;
}

export interface ReplayEvent {
  id: number;
  kind: EditKind;
  hunks: Hunk[] | null;
  content: string | null;
  /** The edit was made to another checkout of this file. */
  foreign: boolean;
}

const TOKEN = /[\p{L}\p{N}_$]+|[^\s\p{L}\p{N}_$,;()'"`]/gu;

/**
 * What is left of a line when a formatter's choices are taken out: whitespace, quote style, trailing commas,
 * optional parentheses and semicolons. Two lines with the same remainder say the same thing.
 * The words stay apart, so that `wait(1, 0)` and `wait(10)` do not become the same text.
 */
export const norm = (s: string): string => (s.match(TOKEN) ?? []).join(" ");

/** Joined text shorter than this is too little to recognise a re-wrapped line by. */
const REFLOW = 8;

/** A line short enough to occur anywhere, such as "}", proves nothing about position. */
const DISTINCT = 4;

/**
 * Finds, for each line of a file, the recorded edit that wrote it.
 *
 * The file is walked backwards through its edits, newest first, the way `git blame` walks commits.
 * Each edit is undone on a model of the file: the lines it added leave the model and take the edit as their author,
 * and the lines it removed come back, so that an older edit finds the file as it left it.
 * A line that is still in the model at the end was written by something no transcript recorded.
 */
export function replay(current: readonly string[], newestFirst: readonly ReplayEvent[]): Array<Credit | null> {
  const credit: Array<Credit | null> = new Array<Credit | null>(current.length).fill(null);
  // The model: line texts, and for each the index of the current line it is, or -1 for a line that no longer exists.
  let texts = current.slice();
  let curs = current.map((_, i) => i);

  const give = (k: number, event: ReplayEvent, evidence: Evidence): void => {
    const c = curs[k]!;
    if (c >= 0 && credit[c] === null) credit[c] = { edit: event.id, evidence: event.foreign ? "elsewhere" : evidence };
  };

  const fits = (q: number, side: readonly Side[]): boolean => {
    if (q < 0 || q + side.length > texts.length) return false;
    for (let i = 0; i < side.length; i++) if (texts[q + i] !== side[i]!.text) return false;
    return true;
  };

  /**
   * State lines that are a re-wrapped form of the written lines between the same two matched lines.
   * A formatter that splits one long line into five leaves no line equal to the original,
   * but the text between the neighbours that did match is still the same text.
   */
  const reflowed = (
    written: readonly string[],
    isPlus: (i: number) => boolean,
    pairs: ReadonlyArray<readonly [number, number]>,
    base: number,
    end: readonly [number, number] | null,
  ): Set<number> => {
    const out = new Set<number>();
    const bounds: Array<readonly [number, number]> = end ? [[-1, -1], ...pairs, end] : [...pairs];
    for (let b = 1; b < bounds.length; b++) {
      const [i1, k1] = bounds[b - 1]!;
      const [i2, k2] = bounds[b]!;
      if (i2 - i1 < 2 || k2 - k1 < 2) continue;
      const wrote: string[] = [];
      let all = true;
      for (let i = i1 + 1; i < i2; i++) {
        if (!isPlus(i)) all = false;
        wrote.push(norm(written[i]!));
      }
      const text = wrote.filter((w) => w !== "").join(" ");
      if (!all || text.length < REFLOW) continue;
      const found: string[] = [];
      for (let k = k1 + 1; k < k2; k++) found.push(norm(texts[base + k]!));
      if (text !== found.filter((w) => w !== "").join(" ")) continue;
      for (let k = k1 + 1; k < k2; k++) out.add(base + k);
    }
    return out;
  };

  /**
   * Whether a line whose form changed still counts as the written line.
   * A distinctive line does. A short one, such as "}" with other spacing, does only between two neighbours
   * that both match the lines next to it, because a short line typed by hand looks the same.
   */
  const holds = (written: string, i: number, k: number, paired: Map<number, number>, count: number): boolean => {
    if (norm(written).length >= DISTINCT) return true;
    const before = i === 0 || paired.get(i - 1) === k - 1;
    const after = i === count - 1 || paired.get(i + 1) === k + 1;
    return before && after;
  };

  const undoCreate = (event: ReplayEvent): void => {
    const lines = splitLines(event.content ?? "");
    const pairs = lcsPairs(lines.map(norm), texts.map(norm));
    if (event.foreign) {
      // A file of the same name in another directory shares a few lines with almost any file.
      // It counts as this file only when most of what was written there is here.
      const telling = (l: string): boolean => norm(l).length >= DISTINCT;
      const wrote = lines.filter(telling).length;
      const here = pairs.filter(([i]) => telling(lines[i]!)).length;
      if (wrote === 0 || here < Math.min(3, wrote) || here * 2 < wrote) return;
    }
    const gone = reflowed(lines, () => true, pairs, 0, [lines.length, texts.length]);
    for (const k of gone) give(k, event, "restyled");
    const paired = new Map(pairs);
    for (const [i, k] of pairs) {
      const same = lines[i] === texts[k];
      if (!same && !holds(lines[i]!, i, k, paired, lines.length)) continue;
      give(k, event, same ? (i === k ? "exact" : "shifted") : "restyled");
      gone.add(k);
    }
    texts = texts.filter((_, k) => !gone.has(k));
    curs = curs.filter((_, k) => !gone.has(k));
  };

  const undoHunk = (event: ReplayEvent, hunk: Hunk): void => {
    const side: Side[] = [];
    let plus = 0;
    for (const l of hunk.lines) {
      const c = l[0];
      if (c === " " || c === "+") side.push({ text: l.slice(1), plus: c === "+" });
      if (c === "+") plus++;
    }
    const m = side.length;
    if (m === 0) {
      // The hunk removed lines and kept no context: the file was emptied.
      if (event.foreign) return;
      const at = Math.min(Math.max(hunk.newStart, 0), texts.length);
      const ghosts = hunk.lines.filter((l) => l[0] === "-").map((l) => l.slice(1));
      texts.splice(at, 0, ...ghosts);
      curs.splice(at, 0, ...ghosts.map(() => -1));
      return;
    }

    const p = hunk.newStart - 1;
    const match = new Int32Array(m).fill(-1);
    let evidence: Evidence | null = null;
    let rewrapped = new Set<number>();

    if (fits(p, side)) {
      for (let i = 0; i < m; i++) match[i] = p + i;
      evidence = "exact";
    } else if (m >= 3 || side.reduce((n, s) => n + norm(s.text).length, 0) >= 12) {
      let best = -1;
      for (let q = 0; q + m <= texts.length; q++) {
        if (texts[q] !== side[0]!.text || !fits(q, side)) continue;
        if (best < 0 || Math.abs(q - p) < Math.abs(best - p)) best = q;
      }
      if (best >= 0) {
        for (let i = 0; i < m; i++) match[i] = best + i;
        evidence = "shifted";
      }
    }

    if (evidence === null) {
      // Something rewrote this region afterwards. Find where most of it still is, then align line by line.
      if (plus === 0) return;
      const where = new Map<string, number[]>();
      for (let k = 0; k < texts.length; k++) {
        const key = norm(texts[k]!);
        if (key.length < DISTINCT) continue;
        const list = where.get(key);
        if (list) list.push(k);
        else where.set(key, [k]);
      }
      const votes = new Map<number, number>();
      for (let i = 0; i < m; i++) {
        const hits = where.get(norm(side[i]!.text));
        if (!hits || hits.length > 12) continue;
        for (const k of hits) votes.set(k - i, (votes.get(k - i) ?? 0) + (side[i]!.plus ? 2 : 1));
      }
      let offset: number | null = null;
      let top = 0;
      for (const [o, n] of votes) {
        if (n > top || (n === top && offset !== null && Math.abs(o - p) < Math.abs(offset - p))) {
          offset = o;
          top = n;
        }
      }
      if (offset === null) return;
      const slack = Math.max(6, m);
      const lo = Math.max(0, offset - slack);
      const hi = Math.min(texts.length, offset + m + slack);
      const pairs = lcsPairs(
        side.map((s) => norm(s.text)),
        texts.slice(lo, hi).map(norm),
      );
      rewrapped = reflowed(
        side.map((x) => x.text),
        (i) => side[i]!.plus,
        pairs,
        lo,
        null,
      );
      let proof = rewrapped.size > 0;
      for (const [i, k] of pairs) {
        match[i] = lo + k;
        if (side[i]!.plus && norm(side[i]!.text).length >= DISTINCT) proof = true;
      }
      // Without one distinctive added line in place, this edit's work is gone. Leave the model alone.
      if (!proof) return;
    }

    let lo = -1;
    let hi = -1;
    for (let i = 0; i < m; i++) {
      if (match[i]! < 0) continue;
      if (lo < 0) lo = match[i]!;
      hi = match[i]!;
    }
    if (lo < 0) return;

    const matched = new Map<number, number>();
    for (let i = 0; i < m; i++) if (match[i]! >= 0) matched.set(i, match[i]!);
    const outTexts: string[] = [];
    const outCurs: number[] = [];
    let sp = lo;
    let si = 0;
    for (const l of hunk.lines) {
      const c = l[0];
      if (c === "-") {
        outTexts.push(l.slice(1));
        outCurs.push(-1);
        continue;
      }
      if (c !== " " && c !== "+") continue;
      const k = match[si]!;
      const s = side[si]!;
      si++;
      if (k < 0) continue;
      // Lines between two matched lines came from outside this edit and stay, unless they are its own text re-wrapped.
      for (; sp < k; sp++) {
        if (rewrapped.has(sp)) {
          give(sp, event, "restyled");
          continue;
        }
        outTexts.push(texts[sp]!);
        outCurs.push(curs[sp]!);
      }
      sp = k + 1;
      if (s.plus && evidence === null && texts[k] !== s.text && !holds(s.text, si - 1, k, matched, m)) {
        // Too little to say that this short line is the one the edit wrote. It stays, with no author.
        outTexts.push(texts[k]!);
        outCurs.push(curs[k]!);
      } else if (s.plus) {
        give(k, event, evidence ?? (texts[k] !== s.text ? "restyled" : k === p + si - 1 ? "exact" : "shifted"));
      } else {
        outTexts.push(texts[k]!);
        outCurs.push(curs[k]!);
      }
    }
    texts.splice(lo, hi - lo + 1, ...outTexts);
    curs.splice(lo, hi - lo + 1, ...outCurs);
  };

  for (const event of newestFirst) {
    if (!curs.some((c) => c >= 0)) break;
    if (event.kind === "delete") {
      if (event.foreign) continue;
      // The file did not exist after this edit. Nothing older can explain a line of it.
      break;
    }
    if (event.kind === "create") {
      undoCreate(event);
      if (!event.foreign) break;
      continue;
    }
    const hunks = event.hunks ?? [];
    // Bottom-up, so that the line numbers of the hunks above stay valid.
    for (let h = hunks.length - 1; h >= 0; h--) undoHunk(event, hunks[h]!);
  }
  return credit;
}

interface Side {
  text: string;
  plus: boolean;
}
