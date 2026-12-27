import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { buildDemo } from "../src/demo.ts";
import type { Demo } from "../src/demo.ts";

/**
 * The whole path, on the invented project: transcripts on disk, the index, git, and the command line.
 * Each test asks the command line for JSON, as a script or an agent would.
 */
const root = mkdtempSync(join(tmpdir(), "jaguk-e2e-"));
const cli = join(import.meta.dirname, "..", "src", "cli.ts");
let demo: Demo;

before(() => {
  demo = buildDemo(join(root, "demo"));
});
after(() => rmSync(root, { recursive: true, force: true }));

function run(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, ...args], {
    cwd: demo.repo,
    encoding: "utf8",
    env: { ...process.env, ...demo.env, NO_COLOR: "1", JAGUK_NO_PAGER: "1" },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function json(args: string[]): any {
  const r = run([...args, "--json"]);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test("status says which session wrote each uncommitted line, and which lines nobody on record wrote", () => {
  const s = json(["status"]);
  assert.equal(s.branch, "main");
  const files = Object.fromEntries(s.files.map((f: { path: string }) => [f.path, f]));
  assert.deepEqual(Object.keys(files).sort(), [
    "README.md",
    "src/format.test.ts",
    "src/format.ts",
    "src/pause.ts",
    "src/timer.ts",
  ]);

  // The Codex session wrote the format file; a formatter re-wrapped its long line afterwards.
  assert.deepEqual(files["src/format.ts"].sessions, { [demo.sessions.format]: 6 });
  assert.deepEqual(files["src/format.ts"].unknown, []);
  // Two sessions wrote the test file.
  assert.deepEqual(files["src/format.test.ts"].sessions, { [demo.sessions.format]: 7, [demo.sessions.pause]: 4 });
  // The pause session edited the timer through a shell script. One constant was changed by sed, which is not on record.
  assert.deepEqual(files["src/timer.ts"].sessions, { [demo.sessions.pause]: 3 });
  assert.deepEqual(files["src/timer.ts"].unknown, [11]);
  assert.equal(files["src/timer.ts"].suspects.length, 1);
  assert.match(files["src/timer.ts"].suspects[0].command, /^sed -i/);
  assert.equal(files["src/timer.ts"].suspects[0].kind, "in-place edit");
  // Nobody ran anything when the README changed.
  assert.deepEqual(files["README.md"].unknown, [4, 5]);
  assert.deepEqual(files["README.md"].suspects, []);
  assert.equal(s.unknownLines, 3);

  const pause = s.sessions.find((x: { session: string }) => x.session === demo.sessions.pause);
  assert.equal(pause.evidence.scripted, 3);
  // The four lines of the test came from a subagent. They link to what the person asked, not to the brief.
  assert.equal(pause.lines, 8);
  assert.deepEqual(
    pause.prompts.map((p: { text: string; lines: number }) => [p.text, p.lines]),
    [["Yes, do that.", 8]],
  );
  assert.equal(pause.live, true);
  // The prompt is only a yes, so the question that it answers comes with it.
  assert.match(pause.prompts[0].answers, /^Shall I let the caller pass seconds too/);
});

test("blame gives each line its session, its evidence and its commit", () => {
  const b = json(["blame", "src/timer.ts"]);
  const line = (n: number): { session: string | null; evidence: string | null; commit: string | null; text: string } =>
    b.lines[n - 1];
  assert.equal(line(1).text, 'import { chime } from "./chime.ts";');
  assert.deepEqual([line(1).session, line(1).evidence], [demo.sessions.chime, "elsewhere"]);
  assert.notEqual(line(1).commit, null);
  assert.deepEqual([line(5).session, line(5).evidence, line(5).commit], [demo.sessions.pause, "scripted", null]);
  assert.deepEqual([line(11).session, line(11).commit], [null, null]);
  assert.deepEqual([line(16).session, line(16).evidence], [demo.sessions.pause, "shifted"]);
  assert.deepEqual([line(3).session, line(3).evidence], [null, null]);
  assert.notEqual(line(3).commit, null);
  assert.deepEqual([b.unknown, b.history], [1, 18]);

  const wrapped = json(["blame", "src/format.ts", "-L", "4,7"]);
  assert.equal(wrapped.lines.length, 4);
  for (const l of wrapped.lines) assert.deepEqual([l.session, l.evidence], [demo.sessions.format, "restyled"]);
});

test("why and log trace a commit back to its sessions", () => {
  const head = json(["why", "HEAD"]);
  assert.equal(head.subject, "feat: chime when the tea is ready");
  assert.equal(head.addedLines, 15);
  assert.equal(head.noSession, 0);
  assert.deepEqual(
    head.sessions.map((s: { session: string; lines: number }) => [s.session, s.lines]),
    [[demo.sessions.chime, 15]],
  );
  assert.match(head.sessions[0].prompts[0].text, /^Play a chime/);

  const log = json(["log"]);
  assert.deepEqual(
    log.commits.map((c: { subject: string; addedLines: number; noSession: number }) => [
      c.subject,
      c.addedLines,
      c.noSession,
    ]),
    [
      ["feat: chime when the tea is ready", 15, 0],
      ["feat: pause and resume the timer", 26, 0],
      ["feat: count down one cup of tea", 27, 27],
    ],
  );
});

test("who lists every recorded edit of a file, and how much of each is left", () => {
  const w = json(["who", "src/timer.ts"]);
  assert.deepEqual(
    w.edits.map((e: { session: string; tool: string; kind: string; alive: number }) => [
      e.session,
      e.tool,
      e.kind,
      e.alive,
    ]),
    [
      [demo.sessions.pause, "Edit", "update", 11],
      [demo.sessions.chime, "Edit", "update", 3],
      [demo.sessions.pause, "Bash", "scripted", 3],
    ],
  );
});

test("live lists the running sessions and the file they both edited", () => {
  const l = json(["live"]);
  const ids = l.sessions.map((s: { session: string }) => s.session).sort();
  assert.deepEqual(ids, [demo.sessions.pause, demo.sessions.format].sort());
  assert.deepEqual(
    l.sharedWorkingTrees.map((g: { sessions: string[] }) => [...g.sessions].sort()),
    [[demo.sessions.pause, demo.sessions.format].sort()],
  );
  const contested = l.contestedFiles.filter((c: { committed: boolean }) => !c.committed);
  assert.deepEqual(
    contested.map((c: { path: string }) => c.path),
    [join(demo.repo, "src/format.test.ts")],
  );
});

test("session lists what one session was asked and what it changed", () => {
  const s = json(["session", "a11ce"]);
  assert.equal(s.session, demo.sessions.pause);
  assert.deepEqual(
    s.turns.map((t: { prompt: string; files: unknown[] }) => [t.prompt.slice(0, 12), t.files.length]),
    [
      ["Add a pause ", 2],
      ["Yes, do that", 1],
      ["Add a test t", 1],
    ],
  );
  // The third turn is the brief that the session gave to a subagent.
  assert.deepEqual(
    s.turns.map((t: { subagent: string | null }) => t.subagent),
    [null, null, "test-writer"],
  );
  // The second turn edited the timer through the shell. Its commands are counted, because they left no edit record.
  assert.deepEqual(s.turns[0].writerCommands, {});
  assert.deepEqual(s.turns[1].writerCommands, { script: 1, formatter: 1, "in-place edit": 1 });
  assert.equal(run(["session", "nope"]).status, 1);
});

test("the text output names the commands that could explain an unknown line", () => {
  const r = run(["status"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /unknown hand/);
  // The command is cut to the width of the screen, so only its start is certain.
  assert.match(r.stdout, /sed -i '' 's\/DEFAULT_MINUTES = 3\/DEFAULT_MINUTES = 4\/'.* ← in-place edit/);
  assert.match(r.stdout, /no session ran a command near that time/);
  assert.doesNotMatch(r.stdout, /\x1b\[/);
});

test("a control character in a file does not reach the terminal", () => {
  const ESC = String.fromCharCode(27);
  const BEL = String.fromCharCode(7);
  writeFileSync(join(demo.repo, "notes.txt"), `first${ESC}]0;retitled${BEL} line\nsecond${ESC}[2J line\n`);
  try {
    const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, "blame", "notes.txt"], {
      cwd: demo.repo,
      encoding: "utf8",
      env: { ...process.env, ...demo.env, FORCE_COLOR: "1", JAGUK_NO_PAGER: "1" },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /first/);
    // Colour codes are this program's own. Nothing else that starts with ESC may pass.
    assert.doesNotMatch(r.stdout.replaceAll(/\x1b\[[0-9;]*m/g, ""), /[\x00-\x09\x0b-\x1f\x7f]/);
    assert.equal(r.stdout.includes(`${ESC}[2J`), false);
  } finally {
    rmSync(join(demo.repo, "notes.txt"));
  }
});

test("map gives every line of the repository a session, the unknown mark or git history", () => {
  const m = json(["map"]);
  assert.equal(m.repository, "tea-timer");
  const byPath = Object.fromEntries(m.files.map((f: { path: string }) => [f.path, f]));
  assert.deepEqual(Object.keys(byPath).sort(), [
    "README.md",
    "src/chime.ts",
    "src/format.test.ts",
    "src/format.ts",
    "src/pause.ts",
    "src/timer.ts",
  ]);
  const index = (id: string): number => m.sessions.findIndex((s: { id: string }) => s.id === id);
  // Runs are [count, who, prompt, evidence, minutes]. -1 is the unknown hand and -2 is git history.
  const who = (path: string): number[] =>
    byPath[path].runs.flatMap((r: number[]) => Array.from({ length: r[0]! }, () => r[1]!));
  assert.deepEqual(who("README.md"), [-2, -2, -2, -1, -1]);
  assert.equal(
    who("src/chime.ts").every((w) => w === index(demo.sessions.chime)),
    true,
  );
  assert.equal(who("src/timer.ts")[10], -1);
  assert.equal(who("src/timer.ts")[4], index(demo.sessions.pause));
  // Every line is in exactly one run.
  for (const f of m.files)
    assert.equal(
      f.runs.reduce((n: number, r: number[]) => n + r[0]!, 0),
      f.lines,
    );
  // The prompt behind a run is text that a person typed.
  const first = byPath["src/chime.ts"].runs[0];
  assert.match(m.prompts[first[2]], /^Play a chime/);
  // A prompt that is only a yes has its question beside it, and another prompt has none.
  assert.equal(m.answers.length, m.prompts.length);
  assert.equal(m.answers[first[2]], null);
  assert.match(m.answers[m.prompts.indexOf("Yes, do that.")], /^Shall I let the caller/);

  // The section has a layer for each session with enough lines, the oldest at the bottom, and every line is in it.
  const inLayers = [...m.section.layers, ...m.section.seams];
  assert.deepEqual(
    inLayers.map((l: { session: number }) => l.session).sort(),
    m.sessions.map((_: unknown, i: number) => i),
  );
  const began = m.section.layers.map((l: { session: number }) => m.sessions[l.session].first);
  assert.deepEqual(
    began,
    [...began].sort((a: number, b: number) => a - b),
  );
  const lines = m.files.reduce((n: number, f: { lines: number }) => n + f.lines, 0);
  assert.equal(inLayers.reduce((n: number, l: { lines: number }) => n + l.lines, 0) + m.section.stoneLines, lines);
  for (const s of m.sessions) assert.match(s.colour, /^#[0-9a-f]{6}$/);
  assert.match(m.prompts[m.section.lead.prompt], /\w/);

  // The page is one file that asks the network for nothing.
  const out = join(root, "map.html");
  const r = run(["map", "--out", out]);
  assert.equal(r.status, 0, r.stderr);
  const html = readFileSync(out, "utf8");
  assert.match(html, /Content-Security-Policy" content="default-src 'none'/);
  assert.doesNotMatch(html, /https?:\/\//);
  assert.equal(statSync(out).mode & 0o777, 0o600);
});
