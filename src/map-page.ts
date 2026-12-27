import { createHash } from "node:crypto";
import type { Section } from "./strata.ts";

/** Codes for a run of lines that no session wrote. A session's run carries its index, zero or more. */
export const UNKNOWN = -1;
export const HISTORY = -2;

export interface MapSession {
  id: string;
  label: string;
  /** The colour of the session's layer in the section, and of its lines in the files. */
  colour: string;
  agent: string;
  model: string;
  first: number;
  last: number;
  lines: number;
  live: boolean;
  /** The prompts behind the most lines, as indices into `prompts`. */
  prompts: number[];
}

export interface MapFile {
  path: string;
  lines: number;
  dirty: boolean;
  /**
   * Runs of consecutive lines:
   * [count, session index or UNKNOWN or HISTORY, prompt index or -1, evidence code, minutes after `epoch` or -1].
   */
  runs: Array<[number, number, number, number, number]>;
}

export interface MapData {
  repository: string;
  branch: string;
  generated: number;
  /** The time of the oldest edit in the page. A run's time is counted in minutes from here. */
  epoch: number;
  /** Files that were left out, and why, for the note under the page. */
  skipped: number;
  sessions: MapSession[];
  prompts: string[];
  /** For each prompt, what the agent had asked, when the prompt is only a short answer to it. */
  answers: Array<string | null>;
  files: MapFile[];
  /** The repository cut open: one layer for each session. */
  section: Section;
}

/** Evidence codes in a run, and the words the page shows for them. */
export const EVIDENCE = [
  "",
  "reformatted since",
  "written in another checkout",
  "written through a script or shell command",
];

const STYLE = `
:root {
  --paper: #f3ede2; --paper-deep: #eae2d3; --ink: #2b2521; --ink-2: #6b5e53; --ink-3: #9b8d7f; --line: #d9cebc;
  --seal: #b5402b; --bark: #3d2c22;
  --history: #ddd2bf; --unknown: #d98a6c; --faded: #ebe4d6; --unknown-faded: #ecd9cf;
  --serif: "Iowan Old Style", "New York", "Palatino Linotype", AppleMyungjo, "Nanum Myeongjo", "Noto Serif KR", serif;
  --sans: "Pretendard", "Pretendard Variable", -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Noto Sans KR", system-ui, sans-serif;
  --mono: "SF Mono", "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace;
}
* { box-sizing: border-box; }
html { background-color: var(--paper); -webkit-text-size-adjust: 100%; }
.grain { position: fixed; inset: 0; width: 100%; height: 100%; z-index: -1; pointer-events: none; }
body { margin: 0; color: var(--ink); font-family: var(--sans); font-size: 16px; line-height: 1.7; -webkit-font-smoothing: antialiased; word-break: keep-all; overflow-wrap: anywhere; }
main { max-width: 1240px; margin: 0 auto; padding: 0 36px 96px; }
svg { display: block; width: 100%; height: auto; overflow: visible; }
p { margin: 0; }
.mono { font-family: var(--mono); }
.serif { font-family: var(--serif); }

.cover { display: grid; grid-template-columns: minmax(0, 4fr) minmax(0, 8fr); gap: 24px 28px; align-items: center; min-height: min(100vh, 1040px); padding: 40px 0 16px; }
.kicker { display: flex; align-items: center; gap: 14px; font-size: 13px; font-weight: 600; letter-spacing: .18em; color: var(--ink-2); }
.seal { width: 44px; height: 44px; flex: none; border-radius: 5px; background: var(--seal); color: var(--paper); display: grid; place-items: center; font-family: var(--serif); font-size: 15px; line-height: 1.05; letter-spacing: 0; text-align: center; }
h1 { font-family: var(--serif); font-weight: 400; font-size: clamp(44px, 5.2vw, 74px); line-height: 1.14; letter-spacing: -.045em; margin: 22px 0 8px; overflow-wrap: break-word; }
h1.long { font-size: clamp(34px, 3.7vw, 52px); }
.byline { font-size: 17px; color: var(--ink-2); }
.lead { font-size: 19px; line-height: 1.75; margin-top: 28px; max-width: 26em; }
.how { margin-top: 32px; font-size: 12px; font-weight: 600; letter-spacing: .14em; color: var(--ink-3); }
.legend { list-style: none; padding: 0; margin: 10px 0 0; border-top: 1px solid var(--line); }
.legend li { padding: 11px 0; border-bottom: 1px solid var(--line); font-size: 14.5px; line-height: 1.6; color: var(--ink-2); }
.finding { font-family: var(--serif); font-size: 20px; line-height: 1.7; letter-spacing: -.03em; margin-top: 26px; max-width: 24em; }
.finding q { margin-top: 10px; padding-left: 14px; border-left: 2px solid var(--seal); font-size: 18px; color: var(--ink-2); quotes: none; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.band { cursor: pointer; }
.find { display: flex; flex-direction: column; gap: 2px; line-height: 1.45; }
.find-n { font-family: var(--mono); font-size: 10.5px; letter-spacing: .02em; color: var(--seal); }
.find-q { font-family: var(--serif); font-size: 14.5px; letter-spacing: -.02em; color: var(--ink); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
@media (max-width: 900px) { .cover { grid-template-columns: 1fr; } }

section { padding-top: 56px; }
.sec-no { font-family: var(--mono); font-size: 12px; letter-spacing: .12em; color: var(--ink-3); }
h2 { font-family: var(--serif); font-weight: 400; font-size: clamp(30px, 3.4vw, 42px); line-height: 1.2; letter-spacing: -.04em; margin: 4px 0 0; }
.sec-lead { margin-top: 10px; font-size: 15px; color: var(--ink-2); max-width: 46em; }

#who { margin-top: 18px; border-top: 1px solid var(--line); }
.who { display: grid; grid-template-columns: 22px 150px minmax(0, 1fr) 76px 250px; gap: 14px; align-items: baseline; width: 100%; padding: 10px 6px; border: 0; border-bottom: 1px solid var(--line); background: none; color: inherit; font: inherit; font-size: 14.5px; text-align: left; cursor: pointer; }
.who:hover { background: var(--paper-deep); }
.who[aria-pressed="true"] { background: var(--paper-deep); box-shadow: inset 3px 0 0 var(--seal); }
.who:focus-visible, .file:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
.swatch { width: 22px; height: 22px; border-radius: 3px; display: grid; place-items: center; align-self: center; font-family: var(--mono); font-size: 11px; font-weight: 700; color: var(--ink); }
.swatch.deep { color: var(--paper); }
.who .when, .who .name { font-family: var(--mono); font-size: 12px; color: var(--ink-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.who .ask { font-family: var(--serif); letter-spacing: -.02em; color: var(--ink-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.who .count { font-family: var(--serif); font-size: 17px; text-align: right; font-variant-numeric: tabular-nums; }
.live { color: var(--seal); }
@media (max-width: 900px) { .who { grid-template-columns: 22px minmax(0, 1fr) 76px; } .who .when, .who .name { display: none; } }

#layout { display: grid; grid-template-columns: minmax(0, 1fr) 280px; gap: 32px; align-items: start; margin-top: 26px; }
#pin { position: sticky; top: 20px; padding: 14px; border: 1px solid var(--line); border-radius: 6px; background: var(--paper-deep); font-size: 13px; }
#pin .path { word-break: break-all; color: var(--ink); }
#pin code { display: block; margin-top: 8px; padding: 6px 8px; border-radius: 4px; background: var(--paper); word-break: break-all; user-select: all; font-size: 12px; }
#pin .row { display: flex; justify-content: space-between; gap: 8px; color: var(--ink-2); margin-top: 3px; }
#city { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 30px 30px; }
.group { margin: 0; max-width: 100%; display: flex; flex-direction: column; }
.group h3 { margin: 6px 0 0; width: 0; min-width: 100%; font-size: 11.5px; font-weight: 500; color: var(--ink-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.group h3 b { color: var(--ink); font-weight: 600; }
.files { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 3px; min-width: 104px; padding-bottom: 1px; border-bottom: 1px solid var(--bark); }
.file { width: var(--w, 11px); padding: 0; border: 0; border-radius: 1px 1px 0 0; cursor: pointer; flex: none; background-color: var(--history); }
.file.dirty { box-shadow: 0 -2px 0 0 var(--seal); }
.file:hover { filter: brightness(.9); }
@media (max-width: 900px) { #layout { grid-template-columns: 1fr; } #pin { position: static; } }

#tip { position: fixed; z-index: 5; max-width: 420px; padding: 9px 11px; border-radius: 6px; background: var(--ink); color: var(--paper); font-size: 12.5px; line-height: 1.5; pointer-events: none; box-shadow: 0 6px 24px rgba(43, 37, 33, .28); }
#tip .t1 { font-weight: 600; word-break: break-all; }
#tip .t2 { opacity: .75; margin-top: 2px; }
#tip .t3 { margin-top: 5px; font-family: var(--serif); }
[hidden] { display: none !important; }
footer { margin-top: 56px; padding-top: 18px; border-top: 1px solid var(--line); font-size: 13.5px; color: var(--ink-2); max-width: 60em; }
footer p + p { margin-top: 6px; }
`;

// The script builds every node with textContent, so text from a prompt or a path is never parsed as markup.
// It uses no template literal, so that this file can hold it as plain text.
const SCRIPT = String.raw`
(function () {
  "use strict";
  var D = JSON.parse(document.getElementById("data").textContent);
  var S = D.section;
  var UNKNOWN = -1, HISTORY = -2;
  var PAPER = "#f3ede2", DEEP = "#eae2d3", INK = "#2b2521", INK2 = "#6b5e53", INK3 = "#9b8d7f", BARK = "#3d2c22", SEAL = "#b5402b";
  // The namespaces are read from the page itself, so that the page names no address at all.
  var NS = document.getElementById("section").namespaceURI, XHTML = document.documentElement.namespaceURI;
  var focus = null;
  var nodes = [];
  var bands = [];

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function sv(tag, attrs, parent, text) {
    var e = document.createElementNS(NS, tag);
    Object.keys(attrs || {}).forEach(function (k) { e.setAttribute(k, String(attrs[k])); });
    if (text !== undefined) e.textContent = text;
    if (parent) parent.appendChild(e);
    return e;
  }
  function num(n) { return n.toLocaleString("en-US"); }
  function date(ts) { return new Date(ts).toLocaleDateString("en-US", { month: "short", day: "numeric" }); }
  function day(ts) {
    var d = new Date(ts);
    return date(ts) + " " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  }
  function f1(n) { return n.toFixed(1); }
  // A colour is dark when a light letter reads better on it.
  function deep(colour) {
    var c = [1, 3, 5].map(function (i) { return parseInt(colour.slice(i, i + 2), 16); });
    return 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2] < 140;
  }
  function paint(run) {
    var code = run[1];
    if (focus !== null && code !== focus) return code === UNKNOWN ? "var(--unknown-faded)" : "var(--faded)";
    if (code === UNKNOWN) return "var(--unknown)";
    if (code === HISTORY) return "var(--history)";
    return D.sessions[code].colour;
  }
  function gradient(file) {
    var stops = [], at = 0;
    for (var i = 0; i < file.runs.length; i++) {
      var from = (at / file.lines) * 100;
      at += file.runs[i][0];
      var to = (at / file.lines) * 100;
      stops.push(paint(file.runs[i]) + " " + from.toFixed(3) + "% " + to.toFixed(3) + "%");
    }
    return stops.length ? "linear-gradient(to bottom, " + stops.join(", ") + ")" : "none";
  }
  function repaint() {
    for (var i = 0; i < nodes.length; i++) nodes[i].style.backgroundImage = gradient(D.files[i]);
    var buttons = document.querySelectorAll(".who");
    for (var j = 0; j < buttons.length; j++) {
      buttons[j].setAttribute("aria-pressed", String(focus !== null && Number(buttons[j].dataset.code) === focus));
    }
    bands.forEach(function (b) { b.node.setAttribute("opacity", focus === null || b.code === focus ? "1" : "0.28"); });
  }
  function setFocus(code) { focus = focus === code ? null : code; repaint(); }

  // Totals.
  var total = 0, unknown = 0, history = 0, bySession = 0;
  D.files.forEach(function (f) {
    f.runs.forEach(function (r) {
      total += r[0];
      if (r[1] === UNKNOWN) unknown += r[0]; else if (r[1] === HISTORY) history += r[0]; else bySession += r[0];
    });
  });
  function pct(n) {
    if (!total || !n) return "0%";
    var p = (n / total) * 100;
    return (p < 10 ? (p < 0.1 ? "under 0.1" : p.toFixed(1)) : String(Math.round(p))) + "%";
  }
  var N = D.sessions.length;

  // The cover.
  document.title = "jaguk · " + D.repository;
  document.getElementById("kicker").textContent = (D.repository + " · " + D.branch).toUpperCase();
  // A long name gets smaller letters, and may break after a mark of punctuation and not inside a word.
  var h1 = document.getElementById("repo");
  h1.appendChild(document.createTextNode("The section of "));
  D.repository.split(/(?<=[_.\-\/])/).forEach(function (part, i) {
    if (i) h1.appendChild(document.createElement("wbr"));
    h1.appendChild(document.createTextNode(part));
  });
  if (D.repository.length > 14) h1.className = "long";
  var byline = document.getElementById("byline");
  if (N) {
    var t0 = Math.min.apply(null, D.sessions.map(function (s) { return s.first; }));
    var t1 = Math.max.apply(null, D.sessions.map(function (s) { return s.last; }));
    byline.textContent = (date(t0) === date(t1) ? date(t0) : date(t0) + " – " + date(t1)) + " · " + num(N) + (N === 1 ? " session" : " sessions");
  } else {
    byline.textContent = "No session on record";
  }
  document.getElementById("lede").textContent = num(total) + " lines, cut open. " + (N
    ? (N === 1 ? "One session" : num(N) + " sessions") + " laid down " + num(bySession) + " of them (" + pct(bySession) + ")" +
      (S.layers.length > 1 ? ", one layer over another." : ".")
    : "No session on record wrote a line that is still here.");
  // A prompt in quotes. One that is only an answer has its question after an arrow. Where there is room for one of the
  // two, the question stands alone behind the arrow, because "yes" says nothing about the work.
  function inFull(i) { return "“" + D.prompts[i] + "”" + (D.answers[i] === null ? "" : " ← “" + D.answers[i] + "”"); }
  function inBrief(i) { return D.answers[i] === null ? "“" + D.prompts[i] + "”" : "← “" + D.answers[i] + "”"; }
  var finding = document.getElementById("finding");
  if (S.lead) {
    var top = D.sessions[S.lead.session];
    finding.appendChild(document.createTextNode(
      (S.layers.length > 1 ? "The thickest layer is " : "Its one layer is ") + pct(top.lines) + " of the repository. " +
      "Its deepest trace is one sentence, with " + num(S.lead.lines) + (S.lead.lines === 1 ? " line" : " lines") + " still standing."));
    finding.appendChild(el("q", "", D.answers[S.lead.prompt] === null ? D.prompts[S.lead.prompt] : inFull(S.lead.prompt)));
  } else {
    finding.hidden = true;
  }

  // The section. The wall is W wide and H high, and every place along it is one of S.bins equal parts of the repository.
  var X0 = 84, Y0 = 78, W = 566, H = 628, B = S.bins;
  var svg = document.getElementById("section");
  var xs = [];
  for (var b = 0; b < B; b++) xs.push(X0 + ((b + 0.5) * W) / B);
  // From the bottom up: the stone, then the layers. tops[k][b] and bottoms[k][b] are heights on the page.
  var stack = [{ thick: S.stone, fill: DEEP, code: HISTORY, grain: "stone" }];
  var GRAINS = ["dots", "hatch", "dash", "", "cross"];
  S.layers.forEach(function (l, k) {
    stack.push({ thick: l.thick, fill: D.sessions[l.session].colour, code: l.session, grain: GRAINS[k % GRAINS.length] });
  });
  var tops = stack.map(function () { return []; }), bottoms = stack.map(function () { return []; });
  for (var c = 0; c < B; c++) {
    var y = Y0 + H;
    for (var k = 0; k < stack.length; k++) {
      var h = stack[k].thick[c] * H;
      bottoms[k][c] = y;
      tops[k][c] = y - h;
      y -= h;
    }
  }
  var surface = tops[stack.length - 1];
  function along(values) {
    var points = [[X0, values[0]]];
    for (var i = 0; i < B; i++) points.push([xs[i], values[i]]);
    points.push([X0 + W, values[B - 1]]);
    return points;
  }
  function line(points) { return "M" + points.map(function (p) { return f1(p[0]) + "," + f1(p[1]); }).join(" L"); }
  function band(k) { return line(along(tops[k]).concat(along(bottoms[k]).reverse())) + "Z"; }
  function groundAt(x) { return surface[Math.min(Math.max(Math.floor(((x - X0) * B) / W), 0), B - 1)]; }
  var GROUND = line(along(surface));

  var defs = sv("defs", {}, svg);
  var wobble = sv("filter", { id: "wobble", x: "-5%", y: "-5%", width: "110%", height: "110%" }, defs);
  sv("feTurbulence", { type: "fractalNoise", baseFrequency: ".018 .05", numOctaves: 2, seed: 7, result: "t" }, wobble);
  sv("feDisplacementMap", { in: "SourceGraphic", in2: "t", scale: 9, xChannelSelector: "R", yChannelSelector: "G" }, wobble);
  var soil = sv("filter", { id: "soil" }, defs);
  sv("feTurbulence", { type: "fractalNoise", baseFrequency: ".9", numOctaves: 2, seed: 3 }, soil);
  sv("feColorMatrix", { values: "0 0 0 0 .24 0 0 0 0 .17 0 0 0 0 .13 0 0 0 .55 -.14" }, soil);
  var pebble = sv("filter", { id: "pebble" }, defs);
  sv("feTurbulence", { type: "fractalNoise", baseFrequency: ".035 .09", numOctaves: 3, seed: 11 }, pebble);
  sv("feColorMatrix", { values: "0 0 0 0 .24 0 0 0 0 .17 0 0 0 0 .13 0 0 0 1.5 -.82" }, pebble);
  sv("path", { d: GROUND + "V" + (Y0 + H) + "H" + X0 + "Z" }, sv("clipPath", { id: "wall" }, defs));
  // The grain of a layer has the ink that shows on the layer's own colour.
  stack.forEach(function (s, k) {
    if (!s.grain) return;
    var ink = k > 0 && deep(s.fill) ? PAPER : BARK;
    var size = { dots: [9, 9], hatch: [8, 8], dash: [16, 7], cross: [12, 12], stone: [58, 38] }[s.grain];
    var attrs = { id: "g" + k, width: size[0], height: size[1], patternUnits: "userSpaceOnUse" };
    if (s.grain === "hatch") attrs.patternTransform = "rotate(38)";
    var p = sv("pattern", attrs, defs);
    if (s.grain === "dots") {
      sv("circle", { cx: 2, cy: 2, r: 0.95, fill: ink }, p);
      sv("circle", { cx: 6.5, cy: 6.5, r: 0.95, fill: ink }, p);
    } else {
      var d = { hatch: "M0 0V8", dash: "M1 3.5H8", cross: "M3 6H9M6 3V9", stone: "M3 11l11-5 13 4 10-6M27 29l12-6 11 5M2 30l9 4M40 12l8 3" }[s.grain];
      sv("path", { d: d, stroke: ink, "stroke-width": 1.1, fill: "none", "stroke-linecap": "round" }, p);
    }
    s.opacity = k === 0 ? 0.42 : ink === PAPER ? 0.26 : 0.3;
  });

  // A tape across the top of the trench, with a mark where each directory begins.
  var TAPE = Y0 - 12;
  var pegs = sv("g", { class: "mono", "font-size": 10.5, fill: INK2 }, svg);
  sv("path", { d: "M" + (X0 - 26) + " " + TAPE + "H" + (X0 + W + 26), stroke: INK3, "stroke-width": 0.9, fill: "none" }, pegs);
  S.pegs.forEach(function (peg, i) {
    var x1 = X0 + peg.at * W;
    var x2 = X0 + (i + 1 < S.pegs.length ? S.pegs[i + 1].at : 1) * W;
    sv("path", { d: "M" + f1(x1) + " " + (TAPE - 6) + "V" + (TAPE + 6), stroke: BARK, "stroke-width": 1.2 }, pegs);
    if (x2 - x1 > 40) {
      var name = peg.name.length > 22 ? peg.name.slice(0, 21) + "…" : peg.name;
      sv("text", { transform: "translate(" + f1((x1 + x2) / 2) + " " + (TAPE - 9) + ") rotate(-34)" }, pegs, name);
    }
  });

  var wall = sv("g", { "clip-path": "url(#wall)" }, svg);
  sv("rect", { x: X0, y: Y0 - 20, width: W, height: H + 20, fill: stack[stack.length - 1].fill }, wall);
  var beds = sv("g", { filter: "url(#wobble)" }, wall);
  stack.forEach(function (s, k) {
    var g = sv("g", { class: "band" }, beds);
    var session = s.code >= 0 ? D.sessions[s.code] : null;
    sv("title", {}, g, session
      ? session.label + " · " + session.agent + " " + session.model + " · " + num(session.lines) + " lines"
      : num(S.stoneLines) + " lines with no session on record");
    sv("path", { d: band(k), fill: s.fill }, g);
    if (s.grain) sv("path", { d: band(k), fill: "url(#g" + k + ")", opacity: s.opacity }, g);
    g.addEventListener("click", function () { setFocus(s.code); });
    bands.push({ node: g, code: s.code });
  });
  stack.forEach(function (s, k) {
    sv("path", { d: line(along(tops[k])), fill: "none", stroke: BARK, "stroke-opacity": 0.78, "stroke-width": 1.25 }, beds);
  });
  // A seam: a session with too few lines for a layer, as a line where it lies in the order.
  S.seams.forEach(function (seam) {
    sv("path", { d: line(along(tops[seam.over])), fill: "none", stroke: SEAL, "stroke-opacity": 0.75, "stroke-width": 1, "stroke-dasharray": "5 4" }, beds);
  });
  sv("rect", { x: X0, y: Y0 - 20, width: W, height: H + 20, filter: "url(#soil)", opacity: 0.5, "pointer-events": "none" }, wall);
  sv("rect", { x: X0, y: Y0 - 20, width: W, height: H + 20, filter: "url(#pebble)", opacity: 0.28, "pointer-events": "none" }, wall);
  // Where the stone goes deeper than the drawing, the wall is broken, as a section drawing breaks a long part.
  if (S.cut > 0) {
    var by = Y0 + H - 30, zig = [];
    for (var z = 0; z <= 28; z++) zig.push([X0 + (z * W) / 28, by + (z % 2 ? -5 : 5)]);
    var lower = zig.map(function (p) { return [p[0], p[1] + 11]; });
    sv("path", { d: line(zig.concat(lower.reverse())) + "Z", fill: PAPER }, wall);
    sv("path", { d: line(zig), fill: "none", stroke: BARK, "stroke-width": 1.2 }, wall);
    sv("path", { d: line(lower.reverse()), fill: "none", stroke: BARK, "stroke-width": 1.2 }, wall);
  }

  // The cut: two sides and a floor. The top is the ground.
  sv("path", { d: "M" + X0 + " " + f1(surface[0]) + "V" + (Y0 + H) + "H" + (X0 + W) + "V" + f1(surface[B - 1]), fill: "none", stroke: BARK, "stroke-width": 2.6, "stroke-linejoin": "round" }, svg);
  sv("path", { d: GROUND, fill: "none", stroke: BARK, "stroke-width": 2.2, "stroke-linejoin": "round" }, svg);
  sv("path", { d: "M" + (X0 - 26) + " " + f1(surface[0]) + "H" + X0 + "M" + (X0 + W) + " " + f1(surface[B - 1]) + "h26", stroke: BARK, "stroke-width": 1.4 }, svg);
  var grass = "";
  for (var gx = X0 + 5; gx < X0 + W; gx += 11) grass += "M" + gx + " " + f1(groundAt(gx)) + "l-2.5 -5M" + (gx + 4) + " " + f1(groundAt(gx)) + "l1 -6";
  sv("path", { d: grass, stroke: INK2, "stroke-width": 0.9, opacity: 0.8, fill: "none" }, svg);

  // The column at the left wall: each layer where it meets the wall, with its letter and the day it began.
  var column = sv("g", { class: "mono", "font-size": 10.5, "text-anchor": "end" }, svg);
  S.labels.forEach(function (l) {
    var s = l.session === null ? null : D.sessions[l.session];
    var my = Y0 + H - l.mark * H, ly = Y0 + H - l.text * H;
    sv("path", { d: "M" + X0 + " " + f1(my) + "L" + (X0 - 9) + " " + f1(ly) + "H" + (X0 - 14), fill: "none", stroke: l.seam ? SEAL : INK3, "stroke-width": 0.9 }, column);
    var text = sv("text", { x: X0 - 18, y: f1(ly + 3.6), fill: INK2 }, column, (s ? date(s.first) : "no record") + " ");
    sv("tspan", { fill: l.seam ? SEAL : INK, "font-weight": 700 }, text, s ? s.label : "·");
  });

  // The traces: where a prompt left the most lines, with a leader to its sentence in the margin.
  var traces = S.traces.map(function (t) {
    var k = t.layer + 1;
    return { x: xs[t.bin], y: (tops[k][t.bin] + bottoms[k][t.bin]) / 2, lines: t.lines, session: D.sessions[t.session], prompt: t.prompt };
  }).sort(function (a, b) { return a.y - b.y; });
  var LX = X0 + W + 40, at = Y0 + 30;
  traces.forEach(function (t, i) {
    t.ly = Math.max(at, Math.min(t.y - 18, Y0 + H - 70 * (traces.length - i)));
    at = t.ly + 70;
  });
  // A leader runs from the mark to the wall's edge at the height of its sentence. Leaders that cross each other
  // say less than none, and then the numbers alone tie a mark to its sentence.
  function crosses(a, b) {
    var ex = X0 + W + 16;
    var side = function (p, q, r) { return (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]); };
    var a1 = [a.x, a.y], a2 = [ex, a.ly + 12], b1 = [b.x, b.y], b2 = [ex, b.ly + 12];
    return side(a1, a2, b1) * side(a1, a2, b2) < 0 && side(b1, b2, a1) * side(b1, b2, a2) < 0;
  }
  var tangled = traces.some(function (a, i) { return traces.slice(i + 1).some(function (b) { return crosses(a, b); }); });
  traces.forEach(function (t, i) {
    var ly = t.ly;
    if (!tangled) sv("path", { d: "M" + f1(t.x) + " " + f1(t.y) + "L" + (X0 + W + 16) + " " + f1(ly + 12) + "H" + (LX - 8), fill: "none", stroke: SEAL, "stroke-width": 1, "stroke-opacity": 0.8 }, svg);
    sv("circle", { cx: f1(t.x), cy: f1(t.y), r: 7.5, fill: SEAL, stroke: PAPER, "stroke-width": 1.6 }, svg);
    sv("text", { x: f1(t.x), y: f1(t.y + 3.6), "text-anchor": "middle", class: "mono", "font-size": 9.5, "font-weight": 700, fill: PAPER }, svg, String(i + 1));
    var box = sv("foreignObject", { x: LX, y: f1(ly), width: 900 - LX - 6, height: 66 }, svg);
    var find = document.createElementNS(XHTML, "div");
    find.className = "find";
    var head = document.createElementNS(XHTML, "span");
    head.className = "find-n";
    head.textContent = (i + 1) + " · " + num(t.lines) + (t.lines === 1 ? " line" : " lines") + " · layer " + t.session.label;
    var said = document.createElementNS(XHTML, "span");
    said.className = "find-q";
    said.textContent = inBrief(t.prompt);
    find.title = inFull(t.prompt);
    find.appendChild(head);
    find.appendChild(said);
    box.appendChild(find);
  });
  var under = sv("g", { class: "mono", "font-size": 11, fill: INK3 }, svg);
  sv("text", { x: X0, y: Y0 + H + 26 }, under, S.cut > 0 ? num(S.cut) + " more lines of stone lie below the break" : "the stone is drawn to scale");
  sv("text", { x: X0 + W, y: Y0 + H + 26, "text-anchor": "end" }, under, num(total) + " lines, end to end");
  svg.setAttribute("aria-label", "The section of " + D.repository + ": " + S.layers.length + " layers over the lines with no session on record");

  // The layers, from the surface down.
  var legend = document.getElementById("who");
  var seamOf = Object.create(null);
  S.seams.forEach(function (seam) { seamOf[seam.session] = true; });
  D.sessions.map(function (s, i) { return i; }).sort(function (a, b) { return D.sessions[b].first - D.sessions[a].first; }).forEach(function (i) {
    var s = D.sessions[i];
    var b = el("button", "who");
    b.type = "button";
    b.dataset.code = String(i);
    b.setAttribute("aria-pressed", "false");
    var sw = el("span", "swatch" + (deep(s.colour) ? " deep" : ""), s.label);
    sw.style.background = s.colour;
    b.appendChild(sw);
    var when = el("span", "when", date(s.first) === date(s.last) ? date(s.first) : date(s.first) + " – " + date(s.last));
    if (s.live) { when.appendChild(document.createTextNode(" ")); when.appendChild(el("span", "live", "● live")); }
    b.appendChild(when);
    b.appendChild(el("span", "ask", s.prompts.length && D.prompts[s.prompts[0]].trim() ? inBrief(s.prompts[0]) : "no prompt on record"));
    b.appendChild(el("span", "count", num(s.lines)));
    b.appendChild(el("span", "name", s.agent + (s.model ? " " + s.model : "") + " · " + s.id.slice(0, 8) + (seamOf[i] ? " · a seam" : "")));
    b.addEventListener("click", function () { setFocus(i); });
    legend.appendChild(b);
  });
  [[UNKNOWN, unknown, "var(--unknown)", "?", "not committed", "an unknown hand: nothing on record wrote these lines"],
   [HISTORY, history, "var(--history)", "·", "before the record", "in git, with no session on record"]].forEach(function (o) {
    if (!o[1]) return;
    var row = el("button", "who");
    row.type = "button";
    row.dataset.code = String(o[0]);
    row.setAttribute("aria-pressed", "false");
    var sw = el("span", "swatch", o[3]);
    sw.style.background = o[2];
    row.appendChild(sw);
    row.appendChild(el("span", "when", o[4]));
    row.appendChild(el("span", "ask", o[5]));
    row.appendChild(el("span", "count", num(o[1])));
    row.appendChild(el("span", "name", pct(o[1])));
    row.addEventListener("click", function () { setFocus(o[0]); });
    legend.appendChild(row);
  });

  // Every file, line by line: one bar for each file, grouped by directory.
  document.documentElement.style.setProperty("--w", (D.files.length <= 60 ? 20 : D.files.length <= 220 ? 15 : D.files.length <= 700 ? 11 : 8) + "px");
  var city = document.getElementById("city");
  var groups = Object.create(null);
  var orderOf = [];
  function blockOf(path, depth) {
    var parts = path.split("/");
    parts.pop();
    return parts.length ? parts.slice(0, depth).join("/") : ".";
  }
  // As deep as the directories go, unless that makes more blocks than a reader can take in.
  var depth = 1;
  [99, 3, 2].some(function (d) {
    var names = Object.create(null);
    D.files.forEach(function (f) { names[blockOf(f.path, d)] = true; });
    if (Object.keys(names).length <= 36) { depth = d; return true; }
    return false;
  });
  D.files.forEach(function (f, i) {
    var dir = blockOf(f.path, depth);
    if (!groups[dir]) { groups[dir] = []; orderOf.push(dir); }
    groups[dir].push(i);
  });
  orderOf.sort();
  nodes = new Array(D.files.length);
  // Half a pixel for a line suits a repository of long files. A small one is drawn larger, up to six pixels a line.
  var tallest = D.files.reduce(function (n, f) { return Math.max(n, f.lines); }, 1);
  var unit = Math.max(0.5, Math.min(6, 320 / tallest));
  orderOf.forEach(function (dir) {
    var g = el("div", "group");
    var lines = groups[dir].reduce(function (n, i) { return n + D.files[i].lines; }, 0);
    var h = el("h3", "mono");
    h.appendChild(el("b", "", dir === "." ? D.repository : dir + "/"));
    h.appendChild(document.createTextNode("  " + num(lines)));
    var box = el("div", "files");
    groups[dir].forEach(function (i) {
      var f = D.files[i];
      var b = el("button", "file" + (f.dirty ? " dirty" : ""));
      b.type = "button";
      b.dataset.i = String(i);
      b.style.height = Math.max(3, Math.min(Math.round(f.lines * unit), 320)) + "px";
      b.setAttribute("aria-label", f.path + ", " + f.lines + " lines");
      nodes[i] = b;
      box.appendChild(b);
    });
    g.appendChild(box);
    g.appendChild(h);
    h.title = h.textContent;
    city.appendChild(g);
  });
  repaint();

  // Tooltip and pinned details.
  var tip = document.getElementById("tip");
  function runAt(file, line) {
    var at = 0;
    for (var i = 0; i < file.runs.length; i++) { at += file.runs[i][0]; if (line <= at) return file.runs[i]; }
    return file.runs[file.runs.length - 1];
  }
  function describe(run) {
    if (!run) return ["", ""];
    if (run[1] === UNKNOWN) return ["unknown hand", "not committed, and nothing on record wrote it"];
    if (run[1] === HISTORY) return ["git history only", "committed, with no session on record"];
    var s = D.sessions[run[1]];
    var how = (run[4] >= 0 ? " · " + day(D.epoch + run[4] * 60000) : "") + (D.evidence[run[3]] ? " · " + D.evidence[run[3]] : "");
    return [s.label + " · " + s.agent + (s.model ? " " + s.model : "") + " · " + s.id.slice(0, 8) + how, run[2] >= 0 ? inFull(run[2]) : ""];
  }
  city.addEventListener("mousemove", function (e) {
    var t = e.target;
    if (!t.classList || !t.classList.contains("file")) { tip.hidden = true; return; }
    var f = D.files[Number(t.dataset.i)];
    var box = t.getBoundingClientRect();
    var line = Math.min(f.lines, Math.max(1, Math.ceil(((e.clientY - box.top) / Math.max(box.height, 1)) * f.lines)));
    var d = describe(runAt(f, line));
    tip.textContent = "";
    tip.appendChild(el("div", "t1 mono", f.path + ":" + line));
    tip.appendChild(el("div", "t2", d[0]));
    if (d[1]) tip.appendChild(el("div", "t3", d[1]));
    tip.hidden = false;
    var x = Math.min(e.clientX + 14, window.innerWidth - tip.offsetWidth - 10);
    var y = e.clientY + 16 + tip.offsetHeight > window.innerHeight ? e.clientY - tip.offsetHeight - 10 : e.clientY + 16;
    tip.style.left = Math.max(6, x) + "px";
    tip.style.top = Math.max(6, y) + "px";
  });
  city.addEventListener("mouseleave", function () { tip.hidden = true; });

  var pin = document.getElementById("pin");
  function showFile(i) {
    var f = D.files[i];
    var counts = Object.create(null);
    f.runs.forEach(function (r) { counts[r[1]] = (counts[r[1]] || 0) + r[0]; });
    pin.textContent = "";
    pin.hidden = false;
    pin.appendChild(el("div", "path mono", f.path));
    pin.appendChild(el("div", "row", num(f.lines) + " lines" + (f.dirty ? " · has uncommitted changes" : "")));
    Object.keys(counts).map(Number).sort(function (a, b) { return counts[b] - counts[a]; }).forEach(function (code) {
      var row = el("div", "row");
      var name = code === UNKNOWN ? "unknown hand" : code === HISTORY ? "git history only" : D.sessions[code].label + " · " + D.sessions[code].agent + " " + D.sessions[code].id.slice(0, 8);
      row.appendChild(el("span", "", name));
      row.appendChild(el("span", "mono", num(counts[code])));
      pin.appendChild(row);
    });
    // The path is quoted for a shell, because the line is there to be copied into one.
    pin.appendChild(el("code", "mono", "jaguk blame '" + f.path.replace(/'/g, "'\\''") + "'"));
  }
  city.addEventListener("click", function (e) {
    var t = e.target;
    if (t.classList && t.classList.contains("file")) showFile(Number(t.dataset.i));
  });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape") { focus = null; repaint(); pin.hidden = true; } });
})();
`;

function digest(text: string): string {
  return `'sha256-${createHash("sha256").update(text).digest("base64")}'`;
}

/** JSON that is safe inside a script element: no sequence can end the element or start a comment. */
function embed(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/[\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`);
}

/**
 * One self-contained page. It loads nothing: the policy in its head forbids every request,
 * and allows only the one style sheet and the one script that are in the page.
 */
export function renderMapPage(data: MapData): string {
  const policy = `default-src 'none'; style-src ${digest(STYLE)}; script-src ${digest(SCRIPT)}; base-uri 'none'; form-action 'none'`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>jaguk</title>
<style>${STYLE}</style>
</head>
<body>
<svg class="grain" aria-hidden="true"><defs><filter id="paper-noise"><feTurbulence type="fractalNoise" baseFrequency=".85" numOctaves="2" stitchTiles="stitch"/><feColorMatrix values="0 0 0 0 .36 0 0 0 0 .28 0 0 0 0 .2 0 0 0 .09 0"/></filter><pattern id="paper" width="220" height="220" patternUnits="userSpaceOnUse"><rect width="220" height="220" filter="url(#paper-noise)"/></pattern></defs><rect width="100%" height="100%" fill="url(#paper)"/></svg>
<main>
<div class="cover">
  <div>
    <div class="kicker"><span class="seal">자<br>국</span><span id="kicker"></span></div>
    <h1 id="repo"></h1>
    <p class="byline" id="byline"></p>
    <p class="lead" id="lede"></p>
    <p class="how">HOW TO READ IT</p>
    <ul class="legend">
      <li>From left to right is the repository: every file, end to end, in the order of its path.</li>
      <li>One layer is one session, and a lower one worked earlier. It is thicker under the files where it wrote more. The pale stone at the bottom is every line with no session on record.</li>
      <li>A red mark is a trace: the place where one prompt left the most lines standing. A dashed red line is a session with too few lines for a layer.</li>
      <li>An arrow stands before the words of the agent. The prompt was only a short answer to them, such as "yes".</li>
    </ul>
    <p class="finding" id="finding"></p>
  </div>
  <div><svg id="section" viewBox="0 0 900 760" role="img"></svg></div>
</div>
<section>
  <p class="sec-no">01</p>
  <h2>The layers, from the surface down</h2>
  <p class="sec-lead">Select a layer, here or in the section, to see only its lines in the files below. Press Escape to clear.</p>
  <div id="who"></div>
</section>
<section>
  <p class="sec-no">02</p>
  <h2>Every file, line by line</h2>
  <p class="sec-lead">Each bar is a file, and its height is its lines, in the colour of the layer that wrote them. A file of more than 640 lines is drawn at the height of 640, to scale. A red roof marks a file with uncommitted changes. Select a bar to get the command that shows the file line by line.</p>
  <div id="layout">
    <div id="city"></div>
    <div id="pin" hidden></div>
  </div>
</section>
<div id="tip" hidden></div>
<footer>
  <p>The area of a layer follows the lines of its session that are still in the files. The large folds come from where the session wrote. The fine tremor of the lines and the grain of the soil are drawn for the eye.</p>
  <p>This page holds prompts from private sessions. It makes no network request.</p>
</footer>
</main>
<script type="application/json" id="data">${embed({ ...data, evidence: EVIDENCE })}</script>
<script>${SCRIPT}</script>
</body>
</html>
`;
}
