/**
 * The section of a repository: its lines laid end to end and cut open, with one layer for each session.
 * This file works out the shape. `src/map-page.ts` draws it. No I/O.
 */

/** A file as the map holds it. A run is `[lines, who, prompt, evidence, minute]`, and `who` below zero is no session. */
export interface SectionFile {
  path: string;
  runs: ReadonlyArray<readonly [number, number, number, number, number]>;
}

export interface SectionSession {
  /** When the session began. The layer of an earlier session lies lower. */
  first: number;
}

export interface Trace {
  session: number;
  /** Index into `layers`. */
  layer: number;
  prompt: number;
  lines: number;
  /** Where along the section the prompt left the most lines. */
  bin: number;
}

export interface Section {
  bins: number;
  /** Lines with no session on record that are not drawn. Above zero, the stone at the bottom is not to scale. */
  cut: number;
  /** Lines with no session on record, drawn or not. */
  stoneLines: number;
  /** How thick the stone is at each place, as a share of the wall's height. */
  stone: number[];
  /** From the bottom up. `thick` is a share of the wall's height at each place. */
  layers: Array<{ session: number; lines: number; thick: number[] }>;
  /** Sessions with too few lines for a layer. `over` is how many layers lie under the seam. */
  seams: Array<{ session: number; lines: number; over: number }>;
  traces: Trace[];
  /** The prompt of the thickest layer that left the most lines. */
  lead: { session: number; prompt: number; lines: number } | null;
  /** Where each directory begins, as a share of the section's length. */
  pegs: Array<{ at: number; name: string }>;
}

export const BINS = 64;

/**
 * A layer needs this share of what is drawn, which is a mean thickness of about six pixels on the page.
 * The lines of the page tremble by four or five pixels, so a thinner layer cannot be told from its neighbours.
 * A session with fewer lines is drawn as a seam, a line without thickness.
 */
export const LAYER_MIN_SHARE = 0.01;

/** Stone that is at most this share of the lines is drawn whole, to scale. */
export const STONE_WHOLE_SHARE = 0.5;

/** Deeper stone is cut to this share of what is drawn. A repository that is older than its record has far more. */
export const STONE_CUT_SHARE = 0.3;

/** How much of a layer's thickness is even. The rest follows where its session wrote. */
const BASE = 0.42;

/**
 * A layer is at most this many times its mean thickness.
 * A session that wrote in one place would stand as a spike, so more of its layer is spread evenly.
 */
const PEAK = 3;

const SIGMA = 2.4;
const REACH = 7;
const TRACES = 6;

const EARTH = ["#5c4130", "#8a6646", "#b28f63", "#cfb289", "#e2cfae"];

/**
 * The colour of the layer at `rank` of `count`, dark for the lowest. Neighbours are set a little apart.
 * A few layers keep to the middle of the range, so that one thick layer is not the darkest earth.
 */
export function tone(rank: number, count: number): string {
  const t = (rank + 1) / (count + 1);
  const at = Math.min(Math.max(t + (rank % 2 ? 0.05 : -0.05), 0), 1) * (EARTH.length - 1);
  const i = Math.min(Math.floor(at), EARTH.length - 2);
  const k = at - i;
  const part = (from: number): number => {
    const a = parseInt(EARTH[i]!.slice(from, from + 2), 16);
    const b = parseInt(EARTH[i + 1]!.slice(from, from + 2), 16);
    return Math.round(a + (b - a) * k);
  };
  return `#${[1, 3, 5].map((from) => part(from).toString(16).padStart(2, "0")).join("")}`;
}

/** The directory that a file's peg names: its first two levels. */
function pegName(path: string): string {
  const parts = path.split("/");
  if (parts.length === 1) return "./";
  return `${parts.slice(0, Math.min(2, parts.length - 1)).join("/")}/`;
}

/** Spreads the counts along the section, so that a layer runs on from file to file. The result has a mean of one. */
function density(counts: readonly number[]): number[] {
  const mean = counts.reduce((n, c) => n + c, 0) / counts.length;
  if (mean === 0) return counts.map(() => 1);
  const spread = counts.map((_, b) => {
    let total = 0;
    let weight = 0;
    for (let k = -REACH; k <= REACH; k++) {
      const j = b + k;
      if (j < 0 || j >= counts.length) continue;
      const w = Math.exp(-(k * k) / (2 * SIGMA * SIGMA));
      total += counts[j]! * w;
      weight += w;
    }
    return total / weight;
  });
  // The ends have fewer neighbours, so the mean is taken again. It keeps the area of a layer in proportion to its lines.
  const spreadMean = spread.reduce((n, v) => n + v, 0) / spread.length;
  return spread.map((v) => v / spreadMean);
}

export function buildSection(files: readonly SectionFile[], sessions: readonly SectionSession[]): Section {
  const total = files.reduce((n, f) => n + f.runs.reduce((m, r) => m + r[0], 0), 0);
  const written = sessions.map(() => 0);
  let stoneLines = 0;
  for (const f of files) {
    for (const [n, who] of f.runs) {
      if (who >= 0) written[who]! += n;
      else stoneLines += n;
    }
  }
  const bySessions = written.reduce((n, w) => n + w, 0);
  const order = sessions.map((_, i) => i).sort((a, b) => sessions[a]!.first - sessions[b]!.first || a - b);
  // What would be drawn if every session had a layer. The few lines of the seams do not change it by much.
  const stoneKept = (inLayers: number): number =>
    inLayers === 0 || stoneLines <= STONE_WHOLE_SHARE * (stoneLines + inLayers)
      ? stoneLines
      : Math.round((STONE_CUT_SHARE / (1 - STONE_CUT_SHARE)) * inLayers);
  const floor = LAYER_MIN_SHARE * (bySessions + stoneKept(bySessions));
  const thickEnough = (i: number): boolean => written[i]! > 0 && written[i]! >= floor;
  const layerSessions = order.filter(thickEnough);
  const layerOf = new Map(layerSessions.map((s, k) => [s, k]));
  const seams = order
    .filter((i) => written[i]! > 0 && !thickEnough(i))
    .map((i) => ({
      session: i,
      lines: written[i]!,
      over: layerSessions.filter((s) => order.indexOf(s) < order.indexOf(i)).length,
    }));

  // What each place of the section holds: the stone, each layer, and each prompt of each layer.
  const stoneAt = new Array<number>(BINS).fill(0);
  const layerAt = layerSessions.map(() => new Array<number>(BINS).fill(0));
  const promptAt = new Map<string, number[]>();
  const pegs: Section["pegs"] = [];
  let at = 0;
  for (const f of files) {
    const name = pegName(f.path);
    if (pegs.at(-1)?.name !== name && total > 0) pegs.push({ at: at / total, name });
    for (const [n, who, prompt] of f.runs) {
      const layer = who >= 0 ? layerOf.get(who) : undefined;
      let bins: number[] | undefined;
      if (layer !== undefined && prompt >= 0) {
        const key = `${layer}:${prompt}`;
        bins = promptAt.get(key);
        if (!bins) promptAt.set(key, (bins = new Array<number>(BINS).fill(0)));
      }
      for (let i = 0; i < n; i++, at++) {
        const b = Math.min(BINS - 1, Math.floor((at * BINS) / total));
        if (who < 0) stoneAt[b]!++;
        else if (layer !== undefined) {
          layerAt[layer]![b]!++;
          if (bins) bins[b]!++;
        }
      }
    }
  }

  const inLayers = layerSessions.reduce((n, s) => n + written[s]!, 0);
  // Without a layer there is nothing to keep visible, and the stone is drawn whole.
  const stoneDrawn = stoneKept(inLayers);
  const drawn = stoneDrawn + inLayers;
  const shape = (counts: readonly number[], size: number): number[] => {
    const d = density(counts);
    const highest = Math.max(...d);
    const even = highest > PEAK ? Math.max(BASE, (highest - PEAK) / (highest - 1)) : BASE;
    return d.map((v) => (drawn > 0 ? (size / drawn) * (even + (1 - even) * v) : 0));
  };
  const stone = shape(stoneAt, stoneDrawn);
  const thick = layerSessions.map((s, k) => shape(layerAt[k]!, written[s]!));
  // The tallest place fills the wall.
  let tallest = 0;
  for (let b = 0; b < BINS; b++) tallest = Math.max(tallest, stone[b]! + thick.reduce((n, t) => n + t[b]!, 0));
  const fit = (values: number[]): number[] => values.map((v) => (tallest > 0 ? v / tallest : 0));

  const prompts = [...promptAt.entries()]
    .map(([key, bins]) => {
      const [layer, prompt] = key.split(":").map(Number) as [number, number];
      return { layer, prompt, bins, lines: bins.reduce((n, c) => n + c, 0) };
    })
    .sort((a, b) => b.lines - a.lines || a.layer - b.layer || a.prompt - b.prompt);
  const traces: Trace[] = [];
  const apart = Math.ceil(BINS / 13);
  for (const p of prompts.slice(0, TRACES)) {
    // Where the prompt's lines are many and its layer is thick, and not on top of another trace.
    const ranked = p.bins
      .map((count, b) => ({ b, weight: count * thick[p.layer]![b]! }))
      .filter(({ b }) => b >= 2 && b < BINS - 2)
      .sort((x, y) => y.weight - x.weight || x.b - y.b);
    const free = ranked.find(({ b }) => traces.every((t) => Math.abs(t.bin - b) >= apart)) ?? ranked[0];
    if (!free) continue;
    traces.push({ session: layerSessions[p.layer]!, layer: p.layer, prompt: p.prompt, lines: p.lines, bin: free.b });
  }

  let lead: Section["lead"] = null;
  if (layerSessions.length > 0) {
    const thickest = layerSessions.reduce((best, s) => (written[s]! > written[best]! ? s : best));
    const top = prompts.find((p) => layerSessions[p.layer] === thickest);
    if (top) lead = { session: thickest, prompt: top.prompt, lines: top.lines };
  }

  return {
    bins: BINS,
    cut: stoneLines - stoneDrawn,
    stoneLines,
    stone: fit(stone),
    layers: layerSessions.map((s, k) => ({ session: s, lines: written[s]!, thick: fit(thick[k]!) })),
    seams,
    traces,
    lead,
    pegs,
  };
}
