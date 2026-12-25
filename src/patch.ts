import { lcsPairs } from "./diff.ts";
import type { Hunk } from "./types.ts";

const HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Parses the hunks of a unified diff. File headers and "\ No newline" markers are skipped. */
export function parseUnifiedDiff(diff: string): Hunk[] {
  const hunks: Hunk[] = [];
  let current: Hunk | null = null;
  for (const raw of diff.split("\n")) {
    // A file with CRLF line ends has them in its diff too. `splitLines` drops them from the file, so drop them here.
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const header = HEADER.exec(line);
    if (header) {
      current = { oldStart: Number(header[1]), newStart: Number(header[3]), lines: [] };
      hunks.push(current);
      continue;
    }
    if (!current) continue;
    const c = line[0];
    if (c === " " || c === "+" || c === "-") current.lines.push(line);
    else if (line === "") current.lines.push(" ");
  }
  // `split` leaves one empty element after the final newline. It is not a context line.
  const last = hunks.at(-1);
  if (last && diff.endsWith("\n") && last.lines.at(-1) === " ") last.lines.pop();
  return hunks.filter((h) => h.lines.length > 0);
}

/** Splits file content into lines the way a diff counts them: no element for the final newline, no "\r". */
export function splitLines(content: string): string[] {
  if (content === "") return [];
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.endsWith("\r")) lines[i] = l.slice(0, -1);
  }
  return lines;
}

export function countChanges(hunks: Hunk[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const h of hunks) {
    for (const l of h.lines) {
      if (l[0] === "+") added++;
      else if (l[0] === "-") removed++;
    }
  }
  return { added, removed };
}

/** Builds the hunks that turn `before` into `after`, with the usual three lines of context. */
export function makeHunks(before: readonly string[], after: readonly string[], context = 3): Hunk[] {
  interface Op {
    t: " " | "-" | "+";
    text: string;
    a: number;
    b: number;
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  for (const [x, y] of [...lcsPairs(before, after), [before.length, after.length] as [number, number]]) {
    for (; i < x; i++) ops.push({ t: "-", text: before[i]!, a: i, b: j });
    for (; j < y; j++) ops.push({ t: "+", text: after[j]!, a: i, b: j });
    if (x < before.length) {
      ops.push({ t: " ", text: before[x]!, a: i, b: j });
      i++;
      j++;
    }
  }
  const hunks: Hunk[] = [];
  let k = 0;
  let floor = 0;
  while (k < ops.length) {
    if (ops[k]!.t === " ") {
      k++;
      continue;
    }
    const start = Math.max(floor, k - context);
    let last = k;
    for (let e = k; e < ops.length && e - last <= 2 * context; e++) if (ops[e]!.t !== " ") last = e;
    const stop = Math.min(ops.length, last + context + 1);
    hunks.push({
      oldStart: ops[start]!.a + 1,
      newStart: ops[start]!.b + 1,
      lines: ops.slice(start, stop).map((o) => o.t + o.text),
    });
    floor = stop;
    k = stop;
  }
  return hunks;
}
