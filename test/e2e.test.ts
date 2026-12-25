import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  assert.equal(pause.live, true);
  assert.match(pause.prompts[0].text, /^Let the caller pass seconds too/);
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
      ["Let the call", 2],
    ],
  );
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
