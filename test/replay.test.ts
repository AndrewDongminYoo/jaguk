import assert from "node:assert/strict";
import { test } from "node:test";
import { lcsPairs } from "../src/diff.ts";
import { makeHunks, parseUnifiedDiff, splitLines } from "../src/patch.ts";
import { replay } from "../src/replay.ts";
import type { ReplayEvent } from "../src/replay.ts";

const lines = (s: string): string[] => splitLines(s);

/** Builds events from successive versions of a file. Version 0 is what existed before any session. */
function history(versions: string[][], options: { createFirst?: boolean } = {}): ReplayEvent[] {
  const events: ReplayEvent[] = [];
  if (options.createFirst) {
    events.push({ id: 0, kind: "create", hunks: null, content: versions[0]!.join("\n") + "\n", foreign: false });
  }
  for (let v = 1; v < versions.length; v++) {
    events.push({
      id: v,
      kind: "update",
      hunks: makeHunks(versions[v - 1]!, versions[v]!),
      content: null,
      foreign: false,
    });
  }
  return events.reverse();
}

const who = (credit: ReturnType<typeof replay>): string => credit.map((c) => (c ? String(c.edit) : ".")).join("");
const how = (credit: ReturnType<typeof replay>): string => credit.map((c) => (c ? c.evidence[0] : ".")).join("");

test("lcsPairs finds the common lines", () => {
  assert.deepEqual(lcsPairs(["a", "b", "c"], ["a", "x", "c"]), [
    [0, 0],
    [2, 2],
  ]);
  assert.deepEqual(lcsPairs([], ["a"]), []);
  assert.deepEqual(lcsPairs(["a", "b", "c", "d"], ["b", "d"]), [
    [1, 0],
    [3, 1],
  ]);
  const a = Array.from({ length: 500 }, (_, i) => `line ${i}`);
  const b = a.filter((_, i) => i % 7 !== 0);
  assert.equal(lcsPairs(a, b).length, b.length);
});

test("makeHunks numbers lines the way a unified diff does", () => {
  const before = lines("a\nb\nc\nd\ne\nf\ng\nh\n");
  const after = lines("a\nb\nc\nd\nE\nf\ng\nh\n");
  const [hunk] = makeHunks(before, after);
  assert.deepEqual(hunk, { oldStart: 2, newStart: 2, lines: [" b", " c", " d", "-e", "+E", " f", " g", " h"] });
});

test("parseUnifiedDiff reads hunks and keeps blank context lines", () => {
  const hunks = parseUnifiedDiff("@@ -1,3 +1,3 @@\n a\n-b\n+B\n \n@@ -9,2 +9,1 @@\n x\n-y\n");
  assert.equal(hunks.length, 2);
  assert.deepEqual(hunks[0], { oldStart: 1, newStart: 1, lines: [" a", "-b", "+B", " "] });
  assert.deepEqual(hunks[1], { oldStart: 9, newStart: 9, lines: [" x", "-y"] });
});

test("a line belongs to the newest edit that wrote it", () => {
  const v0 = lines("one\ntwo\nthree\nfour\nfive\n");
  const v1 = lines("one\nTWO\nthree\nfour\nfive\n");
  const v2 = lines("one\nTWO\nthree\nfour\nfive\nsix\n");
  const v3 = lines("one\nTWO again\nthree\nfour\nfive\nsix\n");
  const credit = replay(v3, history([v0, v1, v2, v3]));
  assert.equal(who(credit), ".3...2");
  assert.equal(how(credit), ".e...e");
});

test("a created file is credited to the write, and nothing older is consulted", () => {
  const v0 = lines("alpha\nbeta\ngamma\n");
  const v1 = lines("alpha\nbeta!\ngamma\n");
  const older: ReplayEvent = {
    id: 9,
    kind: "update",
    hunks: makeHunks(lines("zzz\n"), lines("alpha\n")),
    content: null,
    foreign: false,
  };
  const credit = replay(v1, [...history([v0, v1], { createFirst: true }), older]);
  assert.equal(who(credit), "010");
});

test("lines pushed down by an unrecorded change are still credited, as shifted", () => {
  const v0 = lines("a\nb\nc\nd\ne\nf\ng\nh\n");
  const v1 = lines("a\nb\nc\nd\nnew line here\ne\nf\ng\nh\n");
  const current = ["// header added by hand", "// second header line", ...v1];
  const credit = replay(current, history([v0, v1]));
  assert.equal(who(credit), "......1....");
  assert.equal(credit[6]!.evidence, "shifted");
});

test("a formatter's whitespace change keeps the credit, as restyled", () => {
  const v0 = lines("function f() {\nreturn 1;\n}\n");
  const v1 = lines("function f() {\nconst value = compute( 1,2 );\nreturn value;\n}\n");
  const current = lines("function f() {\n  const value = compute(1, 2);\n  return value;\n}\n");
  const credit = replay(current, history([v0, v1]));
  assert.equal(who(credit), ".11.");
  assert.equal(how(credit), ".rr.");
});

test("a line rewritten by hand has no author", () => {
  const v0 = lines("a\nb\nc\nd\ne\nf\ng\n");
  const v1 = lines("a\nb\nc\nthe agent wrote this\nd\ne\nf\ng\n");
  const current = lines("a\nb\nc\nsomebody else wrote this instead\nd\ne\nf\ng\n");
  assert.equal(who(replay(current, history([v0, v1]))), "........");
});

test("an edit under a hand-edited region still resolves", () => {
  const v0 = lines("a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n");
  const v1 = lines("a\nb\nfirst agent line\nc\nd\ne\nf\ng\nh\ni\nj\n");
  const v2 = lines("a\nb\nfirst agent line\nc\nd\ne\nf\ng\nsecond agent line\nh\ni\nj\n");
  // After both edits, someone replaced line "d" by hand.
  const current = lines("a\nb\nfirst agent line\nc\nD by hand\ne\nf\ng\nsecond agent line\nh\ni\nj\n");
  assert.equal(who(replay(current, history([v0, v1, v2]))), "..1.....2...");
});

test("an edit from another checkout of the same file is credited as elsewhere", () => {
  const v0 = lines("a\nb\nc\nd\ne\nf\ng\n");
  const v1 = lines("a\nb\nc\nwritten in a worktree\nd\ne\nf\ng\n");
  const event: ReplayEvent = { id: 5, kind: "update", hunks: makeHunks(v0, v1), content: null, foreign: true };
  const credit = replay(v1, [event]);
  assert.equal(who(credit), "...5....");
  assert.equal(credit[3]!.evidence, "elsewhere");
});

test("an edit whose lines never reached this file changes nothing", () => {
  const v0 = lines("a\nb\nc\nd\ne\nf\ng\n");
  const elsewhere = lines("a\nb\nc\nabandoned branch\nd\ne\nf\ng\n");
  const foreign: ReplayEvent = { id: 5, kind: "update", hunks: makeHunks(v0, elsewhere), content: null, foreign: true };
  const v1 = lines("a\nb\nc\nd\ne\nkept\nf\ng\n");
  const credit = replay(v1, [foreign, ...history([v0, v1])]);
  assert.equal(who(credit), ".....1..");
});

test("a deleted file hides the edits before the deletion", () => {
  const old: ReplayEvent = { id: 1, kind: "create", hunks: null, content: "a\nb\n", foreign: false };
  const del: ReplayEvent = { id: 2, kind: "delete", hunks: null, content: null, foreign: false };
  assert.equal(who(replay(lines("a\nb\n"), [del, old])), "..");
});

test("replace-all edits with several hunks resolve from the bottom up", () => {
  const v0 = Array.from({ length: 40 }, (_, i) => (i % 10 === 5 ? "old name" : `line ${i}`));
  const v1 = v0.map((l) => (l === "old name" ? "new name" : l));
  const credit = replay(v1, history([v0, v1]));
  assert.deepEqual(
    credit.flatMap((c, i) => (c ? [i] : [])),
    [5, 15, 25, 35],
  );
});

test("a line that a formatter re-wrapped is still credited", () => {
  const written = lines(
    "const a = 1;\nreturn radii.map((radius, k) => pointAt(cx, cy, radius + grow, k, n).map(fixed).join(',')).join(' ');\nconst z = 2;\n",
  );
  const current = lines(
    'const a = 1;\nreturn radii\n  .map((radius, k) =>\n    pointAt(cx, cy, radius + grow, k, n)\n      .map(fixed)\n      .join(","),\n  )\n  .join(" ");\nconst z = 2;\n',
  );
  const create: ReplayEvent = {
    id: 1,
    kind: "create",
    hunks: null,
    content: written.join("\n") + "\n",
    foreign: false,
  };
  const credit = replay(current, [create]);
  assert.equal(who(credit), "111111111");
  // The last line was written as it is, but six new lines above pushed it down.
  assert.equal(how(credit), "errrrrrrs");

  const v0 = lines("first();\nsecond();\nthird();\nfourth();\nfifth();\nsixth();\n");
  const v1 = lines(
    "first();\nsecond();\nthird();\ncallSomething(withOneArgument, andAnother, andAThird);\nfourth();\nfifth();\nsixth();\n",
  );
  const wrapped = lines(
    "first();\nsecond();\nthird();\ncallSomething(\n  withOneArgument,\n  andAnother,\n  andAThird,\n);\nfourth();\nfifth();\nsixth();\n",
  );
  assert.equal(who(replay(wrapped, history([v0, v1]))), "...11111...");
});

test("re-wrapping is not claimed when the text differs", () => {
  const v0 = lines("first();\nsecond();\nthird();\nfourth();\nfifth();\nsixth();\n");
  const v1 = lines(
    "first();\nsecond();\nthird();\ncallSomething(withOneArgument, andAnother);\nfourth();\nfifth();\nsixth();\n",
  );
  const other = lines(
    "first();\nsecond();\nthird();\ncallSomething(\n  aDifferentArgument,\n);\nfourth();\nfifth();\nsixth();\n",
  );
  assert.equal(who(replay(other, history([v0, v1]))), ".........");
});

test("hunks that change the line count are found at their recorded positions", () => {
  const v0 = Array.from({ length: 30 }, (_, i) => `line ${i}`);
  const v1 = v0.flatMap((l, i) =>
    i === 4 || i === 14 || i === 24 ? [l, `added after ${i}`, `and one more after ${i}`] : [l],
  );
  const credit = replay(v1, history([v0, v1]));
  const credited = credit.flatMap((c, i) => (c ? [[i, c.evidence]] : []));
  // Undone from the bottom, every hunk is where the edit recorded it. Undone from the top, the lower ones would have moved.
  assert.deepEqual(credited, [
    [5, "exact"],
    [6, "exact"],
    [17, "exact"],
    [18, "exact"],
    [29, "exact"],
    [30, "exact"],
  ]);
});

test("a line that appeared after the file was created is not given to an edit from before", () => {
  // The file was deleted and written again. An edit of the old file added the same text that someone typed into the new one.
  const before: ReplayEvent = {
    id: 1,
    kind: "update",
    hunks: makeHunks(lines("x\ny\nz\n"), lines("x\nsomebody typed this line\ny\nz\n")),
    content: null,
    foreign: false,
  };
  const create: ReplayEvent = { id: 2, kind: "create", hunks: null, content: "alpha\ngamma\n", foreign: false };
  const credit = replay(lines("alpha\nsomebody typed this line\ngamma\n"), [create, before]);
  assert.equal(who(credit), "2.2");
});
