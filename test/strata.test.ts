import assert from "node:assert/strict";
import { test } from "node:test";
import { BINS, LABEL_GAP, LAYER_MIN_SHARE, STONE_CUT_SHARE, buildSection, tone } from "../src/strata.ts";
import type { SectionFile } from "../src/strata.ts";

/** A file of runs, each `[lines, who, prompt]`. */
const file = (path: string, runs: Array<[number, number, number?]>): SectionFile => ({
  path,
  runs: runs.map(([n, who, prompt]) => [n, who, prompt ?? -1, 0, 0]),
});
const sum = (values: readonly number[]): number => values.reduce((n, v) => n + v, 0);

test("a layer runs the whole width, lies in the order of time, and has the area of its lines", () => {
  // Session 1 began first. Session 0 wrote one file whole, session 1 another, and a third file is in git only.
  const section = buildSection(
    [file("lib/a.ts", [[300, 0, 0]]), file("lib/b.ts", [[100, 1, 1]]), file("old/c.ts", [[100, -2]])],
    [{ first: 200 }, { first: 100 }],
  );
  assert.deepEqual(
    section.layers.map((l) => [l.session, l.lines]),
    [
      [1, 100],
      [0, 300],
    ],
  );
  assert.equal(section.cut, 0);
  for (const layer of section.layers) assert.ok(Math.min(...layer.thick) > 0, "a layer does not pinch out");
  // Areas are in proportion to lines: 300 to 100 to 100.
  const [low, high] = section.layers.map((l) => sum(l.thick));
  assert.ok(Math.abs(high! / low! - 3) < 1e-9);
  assert.ok(Math.abs(sum(section.stone) / low! - 1) < 1e-9);
  // The tallest place fills the wall, and no place is taller.
  const heights = section.stone.map((s, b) => s + sum(section.layers.map((l) => l.thick[b]!)));
  assert.ok(Math.abs(Math.max(...heights) - 1) < 1e-9);
  // A layer is thicker under its own file: session 0 wrote the first three fifths of the lines.
  const top = section.layers[1]!.thick;
  assert.ok(top[4]! > top[BINS - 4]! * 2);
  assert.deepEqual(
    section.pegs.map((p) => p.name),
    ["lib/", "old/"],
  );
});

test("a session with too few lines is a seam, and deep stone is cut where it would hide the layers", () => {
  const section = buildSection(
    [
      file("a.ts", [[1000, 0, 0]]),
      file("b.ts", [[5, 1, 1]]),
      file("c.ts", [[1000, 2, 2]]),
      file("vendor/d.js", [[98000, -2]]),
    ],
    [{ first: 1 }, { first: 2 }, { first: 3 }],
  );
  // 5 lines are under one hundredth of the 2,864 lines that are drawn: 2,005 of sessions and 859 of stone.
  assert.ok(5 < LAYER_MIN_SHARE * 2864 && 1000 > LAYER_MIN_SHARE * 2864);
  assert.deepEqual(
    section.layers.map((l) => l.session),
    [0, 2],
  );
  // The seam lies on the one layer that is older than its session.
  assert.deepEqual(section.seams, [{ session: 1, lines: 5, over: 1 }]);
  assert.equal(section.stoneLines, 98000);
  const drawn = 98000 - section.cut;
  assert.ok(Math.abs(drawn / (drawn + 2000) - STONE_CUT_SHARE) < 0.001);
  assert.ok(
    Math.abs(
      sum(section.stone) / (sum(section.stone) + sum(section.layers.map((l) => sum(l.thick)))) - STONE_CUT_SHARE,
    ) < 0.001,
  );
});

test("a trace is the prompt that left the most lines, inside its own layer and apart from the others", () => {
  const section = buildSection(
    [
      file("a.ts", [
        [400, 0, 0],
        [50, 0, 1],
      ]),
      file("b.ts", [[300, 1, 2]]),
      file("c.ts", [[420, 0, 3]]),
    ],
    [{ first: 1 }, { first: 2 }],
  );
  assert.deepEqual(
    section.traces.map((t) => [t.prompt, t.lines, t.layer]),
    [
      [3, 420, 0],
      [0, 400, 0],
      [2, 300, 1],
      [1, 50, 0],
    ],
  );
  const bins = section.traces.map((t) => t.bin);
  for (const [i, a] of bins.entries()) for (const b of bins.slice(i + 1)) assert.ok(Math.abs(a - b) >= 5);
  // The prompt behind the first 400 lines sits in the first third of the section.
  assert.ok(section.traces[1]!.bin < BINS / 3);
  assert.deepEqual(section.lead, { session: 0, prompt: 3, lines: 420 });
});

test("a repository with no session on record is stone, drawn whole", () => {
  const section = buildSection(
    [
      file("a.ts", [
        [10, -2],
        [2, -1],
      ]),
    ],
    [],
  );
  assert.deepEqual([section.layers.length, section.seams.length, section.traces.length, section.cut], [0, 0, 0, 0]);
  assert.equal(section.stoneLines, 12);
  assert.equal(section.lead, null);
  assert.ok(Math.abs(Math.max(...section.stone) - 1) < 1e-9);
  assert.deepEqual(buildSection([], []).stone.length, BINS);
});

test("the colour of a layer is dark at the bottom and light under the ground", () => {
  const light = (colour: string): number => parseInt(colour.slice(1, 3), 16);
  assert.match(tone(0, 1), /^#[0-9a-f]{6}$/);
  assert.ok(light(tone(0, 8)) < light(tone(3, 8)));
  assert.ok(light(tone(3, 8)) < light(tone(7, 8)));
  assert.notEqual(tone(3, 8), tone(4, 8));
});

test("stone that is no more than half of the lines is drawn whole, and a session that wrote in one place is no spike", () => {
  const even = buildSection([file("a.ts", [[600, 0, 0]]), file("b.ts", [[590, -2]])], [{ first: 1 }]);
  assert.equal(even.cut, 0);
  const deep = buildSection([file("a.ts", [[600, 0, 0]]), file("b.ts", [[610, -2]])], [{ first: 1 }]);
  assert.ok(deep.cut > 0);

  // One session wrote 200 lines in one place of 20,000, and another wrote 200 lines everywhere.
  const spread = Array.from({ length: 100 }, (_, i) =>
    file(`src/f${String(i).padStart(3, "0")}.ts`, [
      [2, 1, 1],
      [98, -2],
    ]),
  );
  const section = buildSection(
    [file("a.ts", [[200, 0, 0]]), ...spread, file("z.ts", [[9800, -2]])],
    [{ first: 1 }, { first: 2 }],
  );
  const [one, all] = section.layers.map((l) => l.thick);
  const mean = (values: readonly number[]): number => sum(values) / values.length;
  assert.ok(Math.max(...one!) <= 3 * mean(one!) + 1e-9);
  assert.ok(Math.max(...one!) > 2.5 * mean(one!), "the place still shows");
  assert.ok(Math.abs(sum(one!) - sum(all!)) < 1e-9, "the two layers have the same area");
});

test("a trace stands where its prompt has lines, also at the ends and between other traces", () => {
  const ends = buildSection(
    [file("a.ts", [[3, 0, 0]]), file("b.ts", [[600, 0, 1]]), file("z.ts", [[3, 0, 2]])],
    [{ first: 1 }],
  );
  const at = new Map(ends.traces.map((t) => [t.prompt, t.bin]));
  assert.deepEqual([at.get(0), at.get(2)], [0, BINS - 1]);
  // Prompts 1 and 2 have 12 lines side by side, in bins 31 and 32 of the section.
  const close = buildSection(
    [
      file("a.ts", [
        [300, 0, 0],
        [6, 0, 1],
        [6, 0, 2],
        [300, 0, 3],
      ]),
    ],
    [{ first: 1 }],
  );
  for (const t of close.traces.filter((t) => t.prompt === 1 || t.prompt === 2)) assert.ok(t.bin === 31 || t.bin === 32);
  const places = close.traces.map((t) => t.bin);
  assert.equal(new Set(places).size, places.length, "no mark hides another");
  // Five prompts wrote in one of 64 places. One mark stands there for them.
  const crowd = buildSection(
    [
      file("a.ts", [
        [640, 0, 0],
        [2, 0, 1],
        [2, 0, 2],
        [2, 0, 3],
        [2, 0, 4],
        [640, 0, 5],
      ]),
    ],
    [{ first: 1 }],
  );
  const stood = crowd.traces.map((t) => t.bin);
  assert.ok(stood.length < 6);
  assert.equal(new Set(stood).size, stood.length, "no mark hides another");
});

test("the names at the wall stay inside it and apart, and the stone and the layers go before the seams", () => {
  const many = Array.from({ length: 60 }, (_, i) =>
    file(`f${String(i).padStart(2, "0")}.ts`, [
      [20 + i, i, i],
      [10, -2],
    ]),
  );
  const few = [
    file("a.ts", [[90000, 0, 0]]),
    ...Array.from({ length: 200 }, (_, i) => file(`g${i}.ts`, [[2, i + 1, i + 1]])),
    file("z.ts", [[50, -2]]),
  ];
  for (const [files, count] of [
    [many, 60],
    [few, 201],
  ] as const) {
    const section = buildSection(
      files,
      Array.from({ length: count }, (_, i) => ({ first: i })),
    );
    const { labels } = section;
    assert.ok(labels.length > 1 && labels.length <= Math.floor(1 / LABEL_GAP));
    for (const [i, l] of labels.entries()) {
      assert.ok(l.text >= 0 && l.text <= 1, `${l.text}`);
      if (i > 0) assert.ok(labels[i - 1]!.text - l.text >= LABEL_GAP - 1e-9);
    }
    assert.ok(labels.some((l) => l.session === null));
    if (count === 201) assert.ok(labels.some((l) => l.session === 0 && !l.seam));
  }
  // With room for all, each name stands at its mark.
  const two = buildSection([file("a.ts", [[50, 0, 0]]), file("b.ts", [[50, 1, 1]])], [{ first: 1 }, { first: 2 }]);
  assert.deepEqual(
    two.labels.map((l) => [l.session, l.text === l.mark]),
    [
      [1, true],
      [0, true],
    ],
  );
});
