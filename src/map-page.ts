import { createHash } from "node:crypto";

/** Codes for a run of lines that no session wrote. A session's run carries its index, zero or more. */
export const UNKNOWN = -1;
export const HISTORY = -2;

export interface MapSession {
  id: string;
  label: string;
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
  files: MapFile[];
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
  --bg: #0d1014; --panel: #14181e; --ink: #e7eaee; --dim: #8a94a3; --rule: #222932;
  --history: #2a313b; --unknown: #f0555b; --faded: #1a1f26; --unknown-faded: #4a2326;
  color-scheme: dark;
}
@media (prefers-color-scheme: light) {
  :root {
    --bg: #f6f5f1; --panel: #ffffff; --ink: #1c2026; --dim: #69727e; --rule: #e2e3e0;
    --history: #d3d6d9; --unknown: #d8363d; --faded: #ecebe6; --unknown-faded: #f1cfd0;
    color-scheme: light;
  }
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0; background: var(--bg); color: var(--ink);
  font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, "Apple SD Gothic Neo", "Segoe UI", sans-serif;
  -webkit-font-smoothing: antialiased;
}
.mono { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-variant-numeric: tabular-nums; }
header { padding: 40px 40px 8px; max-width: 1500px; margin: 0 auto; }
.mark { color: var(--dim); font-size: 13px; letter-spacing: 0.04em; }
.mark b { color: var(--ink); font-weight: 600; margin-right: 6px; }
h1 { margin: 6px 0 0; font-size: 34px; line-height: 1.15; font-weight: 650; letter-spacing: -0.02em; text-wrap: balance; }
h1 span { color: var(--dim); font-weight: 400; }
#lede { margin: 12px 0 0; max-width: 78ch; color: var(--dim); font-size: 15px; text-wrap: pretty; }
#lede b { color: var(--ink); font-weight: 600; }
section, #layout, footer { max-width: 1500px; margin: 0 auto; padding: 0 40px; }
#sharebar { display: flex; height: 14px; margin-top: 26px; border-radius: 4px; overflow: hidden; background: var(--faded); }
#sharebar div { height: 100%; min-width: 2px; }
.caption { display: flex; justify-content: space-between; margin-top: 6px; color: var(--dim); font-size: 12px; }
#time { margin-top: 30px; }
#lanes { position: relative; border-top: 1px solid var(--rule); border-bottom: 1px solid var(--rule); background: var(--panel); }
.lane { position: absolute; height: 7px; border-radius: 3px; min-width: 3px; cursor: pointer; }
.tick { position: absolute; top: 0; bottom: 0; width: 1px; background: var(--rule); }
#layout { display: grid; grid-template-columns: 330px minmax(0, 1fr); gap: 36px; margin-top: 34px; align-items: start; }
@media (max-width: 900px) { #layout { grid-template-columns: 1fr; } header, section, #layout, footer { padding-left: 18px; padding-right: 18px; } }
aside { position: sticky; top: 16px; max-height: calc(100vh - 32px); overflow: auto; padding-right: 4px; }
aside h2, main h2 { margin: 0 0 10px; font-size: 12px; font-weight: 600; letter-spacing: 0.08em; text-transform: uppercase; color: var(--dim); }
.who {
  display: grid; grid-template-columns: 22px 1fr auto; gap: 2px 8px; width: 100%; padding: 9px 10px; margin: 0 0 6px;
  border: 1px solid var(--rule); border-radius: 8px; background: var(--panel); color: inherit; font: inherit; text-align: left; cursor: pointer;
}
.who:hover { border-color: var(--dim); }
.who[aria-pressed="true"] { border-color: var(--ink); }
.who:focus-visible, .file:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
.swatch { width: 18px; height: 18px; border-radius: 5px; display: grid; place-items: center; color: #0d1014; font-weight: 700; font-size: 11px; }
.who .name { font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.who .count { font-size: 12px; color: var(--dim); }
.who .ask { grid-column: 2 / 4; font-size: 12.5px; color: var(--dim); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.who .when { grid-column: 2 / 4; font-size: 11.5px; color: var(--dim); }
.live { color: #3fb968; }
.other { display: flex; align-items: center; gap: 8px; padding: 6px 10px; font-size: 12.5px; color: var(--dim); }
.other i { width: 18px; height: 18px; border-radius: 5px; flex: none; }
#pin { margin-top: 14px; padding: 12px; border: 1px solid var(--rule); border-radius: 8px; background: var(--panel); font-size: 12.5px; }
#pin .path { word-break: break-all; color: var(--ink); }
#pin code { display: block; margin-top: 8px; padding: 6px 8px; border-radius: 6px; background: var(--bg); word-break: break-all; user-select: all; }
#pin .row { display: flex; justify-content: space-between; gap: 8px; color: var(--dim); margin-top: 3px; }
#city { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 30px 30px; }
.group { margin: 0; max-width: 100%; display: flex; flex-direction: column; }
.group h3 { margin: 6px 0 0; width: 0; min-width: 100%; font-size: 11.5px; font-weight: 500; color: var(--dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.group h3 b { color: var(--ink); font-weight: 600; }
.files { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 3px; min-width: 104px; padding-bottom: 1px; border-bottom: 1px solid var(--rule); }
.file { width: var(--w, 11px); padding: 0; border: 0; border-radius: 2px 2px 0 0; cursor: pointer; flex: none; background-color: var(--history); }
.file.dirty { box-shadow: 0 -2px 0 0 #e0b341; }
.file:hover { filter: brightness(1.25); }
.head { display: flex; justify-content: space-between; align-items: center; gap: 16px; margin-bottom: 14px; }
.head h2 { margin: 0; }
.modes { display: inline-flex; border: 1px solid var(--rule); border-radius: 7px; overflow: hidden; }
.modes button { padding: 4px 12px; border: 0; background: transparent; color: var(--dim); font: inherit; font-size: 12.5px; cursor: pointer; }
.modes button[aria-pressed="true"] { background: var(--ink); color: var(--bg); }
.modes button:focus-visible { outline: 2px solid var(--ink); outline-offset: -2px; }
#scale { display: flex; align-items: center; gap: 8px; margin: -4px 0 16px; color: var(--dim); font-size: 12px; }
#scale i { display: block; width: 180px; height: 8px; border-radius: 4px; }
#tip {
  position: fixed; z-index: 10; max-width: 420px; padding: 9px 11px; border-radius: 8px; pointer-events: none;
  background: var(--panel); border: 1px solid var(--dim); box-shadow: 0 8px 30px rgba(0, 0, 0, 0.35); font-size: 12.5px;
}
#tip .t1 { font-weight: 600; word-break: break-all; }
#tip .t2 { color: var(--dim); margin-top: 2px; }
#tip .t3 { margin-top: 5px; }
footer { margin-top: 36px; padding-bottom: 60px; color: var(--dim); font-size: 12px; max-width: 1500px; }
footer p { margin: 4px 0; max-width: 90ch; }
`;

// This script runs in the page. It builds every node with textContent, so text from a prompt or a path is never parsed as markup.
// It uses no template literal, so that this file can hold it as plain text.
const SCRIPT = String.raw`
(function () {
  "use strict";
  var D = JSON.parse(document.getElementById("data").textContent);
  var UNKNOWN = -1, HISTORY = -2;
  var focus = null;
  var mode = "who";
  var nodes = [];
  var newest = 0;
  var seen = Object.create(null);
  D.files.forEach(function (f) { f.runs.forEach(function (r) { if (r[4] >= 0) { seen[r[4]] = true; if (r[4] > newest) newest = r[4]; } }); });
  var moments = Object.keys(seen).map(Number).sort(function (a, b) { return a - b; });
  var rank = Object.create(null);
  moments.forEach(function (m, i) { rank[m] = moments.length > 1 ? i / (moments.length - 1) : 1; });
  // Dark for the oldest line, bright for the newest.
  var RAMP = [[59, 40, 120], [53, 96, 141], [33, 145, 140], [94, 201, 98], [253, 231, 37]];
  function shade(t) {
    var at = t * (RAMP.length - 1);
    var i = Math.min(Math.floor(at), RAMP.length - 2);
    var k = at - i;
    var c = [0, 1, 2].map(function (j) { return Math.round(RAMP[i][j] + (RAMP[i + 1][j] - RAMP[i][j]) * k); });
    return "rgb(" + c.join(",") + ")";
  }
  function ramp(minutes) { return shade(rank[minutes] === undefined ? 1 : rank[minutes]); }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function num(n) { return n.toLocaleString("en-US"); }
  function day(ts) {
    var d = new Date(ts);
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric" }) + " " +
      String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  }
  function paint(run) {
    var code = run[1];
    if (focus !== null && code !== focus) return code === UNKNOWN ? "var(--unknown-faded)" : "var(--faded)";
    if (code === UNKNOWN) return "var(--unknown)";
    if (code === HISTORY) return "var(--history)";
    return mode === "when" ? ramp(run[4]) : D.sessions[code].colour;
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
    var lanes = document.querySelectorAll(".lane");
    for (var k = 0; k < lanes.length; k++) {
      lanes[k].style.opacity = focus === null || Number(lanes[k].dataset.code) === focus ? "1" : "0.18";
    }
  }
  function setFocus(code) { focus = focus === code ? null : code; repaint(); }

  // Two ways to colour the same lines: by who wrote them, and by when.
  var modes = document.getElementById("modes");
  var scale = document.getElementById("scale");
  [["who", "who"], ["when", "when"]].forEach(function (m) {
    var b = el("button", "", m[1]);
    b.type = "button";
    b.setAttribute("aria-pressed", String(m[0] === mode));
    b.addEventListener("click", function () {
      mode = m[0];
      var all = modes.querySelectorAll("button");
      for (var i = 0; i < all.length; i++) all[i].setAttribute("aria-pressed", String(all[i] === b));
      scale.hidden = mode !== "when";
      repaint();
    });
    modes.appendChild(b);
  });
  var bar = el("i");
  bar.style.background = "linear-gradient(to right, " + [0, 0.25, 0.5, 0.75, 1].map(shade).join(", ") + ")";
  scale.appendChild(el("span", "", "first edit " + day(D.epoch)));
  scale.appendChild(bar);
  scale.appendChild(el("span", "", "last edit " + day(D.epoch + newest * 60000)));
  // A link that ends in #when opens the page coloured by time.
  if (location.hash === "#when") modes.querySelectorAll("button")[1].click();
  document.documentElement.style.setProperty("--w", (D.files.length <= 60 ? 20 : D.files.length <= 220 ? 15 : D.files.length <= 700 ? 11 : 8) + "px");

  // Totals.
  var total = 0, unknown = 0, history = 0, bySession = 0;
  D.files.forEach(function (f) {
    f.runs.forEach(function (r) {
      total += r[0];
      if (r[1] === UNKNOWN) unknown += r[0]; else if (r[1] === HISTORY) history += r[0]; else bySession += r[0];
    });
  });
  var pct = function (n) { return total ? Math.round((n / total) * 100) + "%" : "0%"; };

  document.title = "jaguk · " + D.repository;
  var h1 = document.getElementById("repo");
  h1.textContent = D.repository + " ";
  h1.appendChild(el("span", "", "(" + D.branch + ")"));
  var lede = document.getElementById("lede");
  var parts = [
    ["b", num(total) + " lines"], ["", " in " + num(D.files.length) + " files. "],
    ["b", num(D.sessions.length) + (D.sessions.length === 1 ? " session" : " sessions")],
    ["", " wrote " + num(bySession) + " of them (" + pct(bySession) + "). "],
    ["", num(history) + " are in git with no session on record. "],
    ["", unknown ? num(unknown) + " are not committed, and nothing on record wrote them." : ""]
  ];
  parts.forEach(function (p) { lede.appendChild(p[0] ? el(p[0], "", p[1]) : document.createTextNode(p[1])); });

  var share = document.getElementById("sharebar");
  D.sessions.forEach(function (s, i) {
    var seg = el("div");
    seg.style.width = (s.lines / Math.max(total, 1)) * 100 + "%";
    seg.style.background = s.colour;
    seg.title = s.label + " · " + num(s.lines) + " lines";
    share.appendChild(seg);
  });
  [[unknown, "var(--unknown)", "unknown"], [history, "var(--history)", "git history only"]].forEach(function (o) {
    if (!o[0]) return;
    var seg = el("div");
    seg.style.width = (o[0] / Math.max(total, 1)) * 100 + "%";
    seg.style.background = o[1];
    seg.title = o[2] + " · " + num(o[0]) + " lines";
    share.appendChild(seg);
  });
  document.getElementById("sharecap").appendChild(el("span", "", "sessions " + pct(bySession)));
  document.getElementById("sharecap").appendChild(el("span", "", (unknown ? "unknown " + pct(unknown) + " · " : "") + "git history only " + pct(history)));

  // Timeline: one bar for each session, in as few rows as fit.
  var lanesBox = document.getElementById("lanes");
  if (D.sessions.length) {
    var t0 = Math.min.apply(null, D.sessions.map(function (s) { return s.first; }));
    var t1 = Math.max.apply(null, D.sessions.map(function (s) { return s.last; }));
    var span = Math.max(t1 - t0, 60000);
    var rows = [];
    var order = D.sessions.map(function (s, i) { return i; }).sort(function (a, b) { return D.sessions[a].first - D.sessions[b].first; });
    order.forEach(function (i) {
      var s = D.sessions[i];
      var left = ((s.first - t0) / span) * 100;
      var width = Math.max(((s.last - s.first) / span) * 100, 0.4);
      var row = 0;
      while (row < rows.length && rows[row] > left - 0.3 && row < 11) row++;
      rows[row] = left + width;
      var bar = el("div", "lane");
      bar.dataset.code = String(i);
      bar.style.left = Math.min(left, 99.6) + "%";
      bar.style.width = Math.min(width, 100 - Math.min(left, 99.6)) + "%";
      bar.style.top = 8 + row * 11 + "px";
      bar.style.background = s.colour;
      bar.title = s.label + " · " + s.agent + " " + s.model + " · " + day(s.first) + " → " + day(s.last);
      bar.addEventListener("click", function () { setFocus(i); });
      lanesBox.appendChild(bar);
    });
    lanesBox.style.height = 16 + Math.max(rows.length, 1) * 11 + "px";
    for (var q = 1; q < 4; q++) {
      var tick = el("div", "tick");
      tick.style.left = q * 25 + "%";
      lanesBox.appendChild(tick);
    }
    var cap = document.getElementById("timecap");
    cap.appendChild(el("span", "", day(t0)));
    cap.appendChild(el("span", "", "when each session worked"));
    cap.appendChild(el("span", "", day(t1)));
  } else {
    document.getElementById("time").hidden = true;
  }

  // Legend.
  var legend = document.getElementById("who");
  D.sessions.forEach(function (s, i) {
    var b = el("button", "who");
    b.type = "button";
    b.dataset.code = String(i);
    b.setAttribute("aria-pressed", "false");
    var sw = el("span", "swatch", s.label);
    sw.style.background = s.colour;
    b.appendChild(sw);
    var name = el("span", "name mono", s.agent + (s.model ? " " + s.model : "") + " · " + s.id.slice(0, 8));
    b.appendChild(name);
    b.appendChild(el("span", "count mono", num(s.lines) + " · " + pct(s.lines)));
    if (s.prompts.length) b.appendChild(el("span", "ask", "“" + D.prompts[s.prompts[0]] + "”"));
    var when = el("span", "when", day(s.first) + " → " + day(s.last));
    if (s.live) { when.appendChild(document.createTextNode("  ")); when.appendChild(el("span", "live", "● live")); }
    b.appendChild(when);
    b.addEventListener("click", function () { setFocus(i); });
    legend.appendChild(b);
  });
  [[UNKNOWN, unknown, "var(--unknown)", "unknown hand: not committed, nothing on record wrote it"],
   [HISTORY, history, "var(--history)", "git history only: committed, no session on record"]].forEach(function (o) {
    if (!o[1]) return;
    var row = el("button", "who");
    row.type = "button";
    row.dataset.code = String(o[0]);
    row.setAttribute("aria-pressed", "false");
    var sw = el("span", "swatch", o[0] === UNKNOWN ? "?" : "·");
    sw.style.background = o[2];
    row.appendChild(sw);
    row.appendChild(el("span", "name", o[3].split(":")[0]));
    row.appendChild(el("span", "count mono", num(o[1]) + " · " + pct(o[1])));
    row.appendChild(el("span", "ask", o[3].split(": ")[1]));
    row.addEventListener("click", function () { setFocus(o[0]); });
    legend.appendChild(row);
  });

  // The city: one building for each file, grouped by directory.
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
    return [s.label + " · " + s.agent + (s.model ? " " + s.model : "") + " · " + s.id.slice(0, 8) + how, run[2] >= 0 ? "“" + D.prompts[run[2]] + "”" : ""];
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
<header>
  <div class="mark"><b>자국</b>jaguk map</div>
  <h1 id="repo"></h1>
  <p id="lede"></p>
</header>
<section>
  <div id="sharebar"></div>
  <div class="caption" id="sharecap"></div>
</section>
<section id="time">
  <div id="lanes"></div>
  <div class="caption" id="timecap"></div>
</section>
<div id="layout">
  <aside>
    <h2>Who wrote it</h2>
    <div id="who"></div>
    <div id="pin" hidden></div>
  </aside>
  <main>
    <div class="head"><h2>Every file, line by line</h2><div class="modes" id="modes" role="group" aria-label="Colour by"></div></div>
    <div id="scale" hidden></div>
    <div id="city"></div>
  </main>
</div>
<div id="tip" hidden></div>
<footer>
  <p>Each building is a file, and each floor is a line. A block is a directory, with its line count under it. A file of more than 640 lines is drawn at the height of 640, to scale. A yellow roof marks a file with uncommitted changes.</p>
  <p>"who" colours a line by the session that wrote it. "when" colours it by the time it was written, dark for the oldest and bright for the newest.</p>
  <p>Select a session to see only its lines. Select a building to get the command that shows the file line by line. Press Escape to clear.</p>
  <p>This page holds prompts from private sessions. It makes no network request.</p>
</footer>
<script type="application/json" id="data">${embed({ ...data, evidence: EVIDENCE })}</script>
<script>${SCRIPT}</script>
</body>
</html>
`;
}
