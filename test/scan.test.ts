import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { after, test } from "node:test";
import { updateIndex } from "../src/indexer.ts";
import { cleanPrompt, clipCommand, scanClaude } from "../src/scan-claude.ts";
import { scanCodex } from "../src/scan-codex.ts";
import { Store, fileNames, isScratch } from "../src/store.ts";
import { excerpt, mutatorKind, suspectsNear } from "../src/suspects.ts";
import { emptyState } from "../src/types.ts";
import type { CmdRec } from "../src/types.ts";

const dir = mkdtempSync(join(tmpdir(), "jaguk-scan-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const SESSION = "5e551000-0000-4000-8000-000000000001";
const base = (ts: string): object => ({ sessionId: SESSION, timestamp: ts, cwd: "/work/app", gitBranch: "main" });

const prompt = (ts: string, text: string, extra: object = {}): string =>
  JSON.stringify({ ...base(ts), type: "user", message: { role: "user", content: text }, ...extra });

const bash = (ts: string, command: string): string =>
  JSON.stringify({
    ...base(ts),
    type: "assistant",
    message: { model: "claude-test-1", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command } }] },
  });

const edited = (ts: string, path: string, extra: object = {}): string =>
  JSON.stringify({
    ...base(ts),
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "ok" }] },
    toolUseResult: {
      filePath: path,
      oldString: "a",
      newString: "b",
      structuredPatch: [
        {
          oldStart: 3,
          oldLines: 2,
          newStart: 3,
          newLines: 3,
          lines: [" keep", "-a", "+b", "+c", "\\ No newline at end of file"],
        },
      ],
    },
    ...extra,
  });

const created = (ts: string, path: string, content: string): string =>
  JSON.stringify({
    ...base(ts),
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t3", content: "ok" }] },
    toolUseResult: { type: "create", filePath: path, content, structuredPatch: [] },
  });

test("cleanPrompt keeps what a person typed and drops what the harness wrote", () => {
  assert.equal(cleanPrompt("  fix the bug  "), "fix the bug");
  assert.equal(
    cleanPrompt(
      "<command-message>x</command-message><command-name>/review</command-name><command-args>the diff</command-args>",
    ),
    "/review the diff",
  );
  assert.equal(cleanPrompt("do it<system-reminder>ignore</system-reminder>"), "do it");
  assert.equal(cleanPrompt("<task-notification>done</task-notification>"), null);
  assert.equal(cleanPrompt("<local-command-stdout>ok</local-command-stdout>"), null);
  assert.equal(cleanPrompt("[Image: original 10x10, displayed at 5x5.]"), null);
  assert.equal(cleanPrompt('<pasted_content id="a1">please\nhelp</pasted_content id="a1">'), "please\nhelp");
});

test("scanClaude reads prompts, edits and commands, and links each edit to its prompt", () => {
  const file = join(dir, "one.jsonl");
  writeFileSync(
    file,
    [
      JSON.stringify({ type: "custom-title", customTitle: "Fix it", sessionId: SESSION }),
      prompt("2026-01-01T00:00:00Z", "first request"),
      prompt("2026-01-01T00:00:01Z", "a hook wrote this", { isMeta: true }),
      bash("2026-01-01T00:00:02Z", "ls src"),
      created("2026-01-01T00:00:03Z", "/work/app/new.ts", "one\ntwo\n"),
      prompt("2026-01-01T00:01:00Z", "second request"),
      edited("2026-01-01T00:01:05Z", "/work/app/old.ts"),
      edited("2026-01-01T00:01:06Z", "/work/app/copied.ts", { forkedFrom: { sessionId: "other" } }),
      JSON.stringify({
        ...base("2026-01-01T00:01:07Z"),
        type: "user",
        toolUseResult: "Error: no such file",
        message: { content: [] },
      }),
    ].join("\n") + "\n",
  );
  const r = scanClaude(file, 0, null, null);
  assert.deepEqual(
    r.prompts.map((p) => [p.seq, p.text]),
    [
      [1, "first request"],
      [2, "second request"],
    ],
  );
  assert.equal(r.edits.length, 2);
  const [write, edit] = r.edits;
  assert.deepEqual(
    [write!.kind, write!.tool, write!.path, write!.promptSeq, write!.added, write!.content, write!.model],
    ["create", "Write", "/work/app/new.ts", 1, 2, "one\ntwo\n", "claude-test-1"],
  );
  assert.deepEqual([edit!.kind, edit!.tool, edit!.promptSeq, edit!.added, edit!.removed], ["update", "Edit", 2, 2, 1]);
  assert.deepEqual(edit!.hunks, [{ oldStart: 3, newStart: 3, lines: [" keep", "-a", "+b", "+c"] }]);
  assert.deepEqual(
    r.cmds.map((c) => [c.command, c.promptSeq]),
    [["ls src", 1]],
  );
  assert.deepEqual(
    r.sessions.map((s) => [s.id, s.title, s.cwd, s.branch, s.model]),
    [[SESSION, "Fix it", "/work/app", "main", "claude-test-1"]],
  );
});

test("scanClaude resumes where it stopped and leaves a half-written line for later", () => {
  const file = join(dir, "grow.jsonl");
  writeFileSync(
    file,
    `${prompt("2026-01-01T00:00:00Z", "start")}\n${edited("2026-01-01T00:00:01Z", "/work/app/a.ts")}\n`,
  );
  const first = scanClaude(file, 0, null, null);
  assert.equal(first.edits.length, 1);

  const half = edited("2026-01-01T00:00:02Z", "/work/app/b.ts");
  appendFileSync(file, half.slice(0, 40));
  const second = scanClaude(file, first.offset, first.state, null);
  assert.equal(second.edits.length, 0);
  assert.equal(second.offset, first.offset);

  appendFileSync(file, `${half.slice(40)}\n`);
  const third = scanClaude(file, second.offset, second.state, null);
  assert.deepEqual(
    third.edits.map((e) => [e.path, e.promptSeq]),
    [["/work/app/b.ts", 1]],
  );
});

test("scanCodex reads applied patches, prompts and commands", () => {
  const id = "0c0de000-0000-4000-8000-000000000002";
  const file = join(dir, `rollout-2026-01-01T00-00-00-${id}.jsonl`);
  const item = (ts: string, it: object): string =>
    JSON.stringify({ timestamp: ts, type: "event_msg", payload: { type: "item_completed", item: it } });
  writeFileSync(
    file,
    [
      JSON.stringify({ timestamp: "2026-01-01T00:00:00Z", type: "session_meta", payload: { id, cwd: "/work/app" } }),
      JSON.stringify({
        timestamp: "2026-01-01T00:00:00Z",
        type: "turn_context",
        payload: { model: "gpt-test", cwd: "/work/app" },
      }),
      item("2026-01-01T00:00:01Z", { type: "UserMessage", content: [{ type: "text", text: "tidy the config" }] }),
      item("2026-01-01T00:00:02Z", {
        type: "CommandExecution",
        command: ["/bin/zsh", "-lc", "cat config.toml"],
        cwd: "file:///work/app",
        status: "completed",
      }),
      item("2026-01-01T00:00:03Z", {
        type: "FileChange",
        status: "completed",
        changes: {
          "/work/app/config.toml": {
            type: "update",
            unified_diff: "@@ -1,2 +1,2 @@\n a = 1\n-b = 2\n+b = 3\n",
            move_path: null,
          },
          "/work/app/new.toml": { type: "add", unified_diff: "@@ -0,0 +1,2 @@\n+x = 1\n+y = 2\n", move_path: null },
          "/work/app/gone.toml": { type: "delete", unified_diff: "", move_path: null },
        },
      }),
      item("2026-01-01T00:00:04Z", {
        type: "FileChange",
        status: "failed",
        changes: { "/work/app/no.toml": { type: "add", unified_diff: "@@ -0,0 +1 @@\n+z\n" } },
      }),
    ].join("\n") + "\n",
  );
  const r = scanCodex(file, 0, null);
  assert.deepEqual(
    r.sessions.map((s) => [s.id, s.agent, s.cwd, s.model]),
    [[id, "codex", "/work/app", "gpt-test"]],
  );
  assert.deepEqual(
    r.prompts.map((p) => p.text),
    ["tidy the config"],
  );
  assert.deepEqual(
    r.cmds.map((c) => [c.command, c.cwd]),
    [["cat config.toml", "/work/app"]],
  );
  assert.deepEqual(
    r.edits.map((e) => [e.path, e.kind, e.added, e.removed, e.promptSeq, e.model]),
    [
      ["/work/app/config.toml", "update", 1, 1, 1, "gpt-test"],
      ["/work/app/new.toml", "create", 2, 0, 1, "gpt-test"],
      ["/work/app/gone.toml", "delete", 0, 0, 1, "gpt-test"],
    ],
  );
  assert.equal(r.edits[1]!.content, "x = 1\ny = 2");
});

test("mutatorKind tells a command that can write files from one that only reads", () => {
  assert.equal(mutatorKind("rg -n TODO src/"), null);
  assert.equal(mutatorKind("git status --short"), null);
  assert.equal(mutatorKind("npm test 2>&1 | tail -5"), null);
  assert.equal(mutatorKind("cat a.txt > /dev/null"), null);
  assert.equal(mutatorKind("npx prettier --write src/"), "formatter");
  assert.equal(mutatorKind("trunk fmt"), "formatter");
  assert.equal(mutatorKind("git -C /repo checkout -- src/a.ts"), "git");
  assert.equal(mutatorKind("flutter pub run build_runner build"), "generator");
  assert.equal(mutatorKind("sed -i '' 's/a/b/' src/a.ts"), "in-place edit");
  assert.equal(mutatorKind("mv a.ts b.ts"), "file move");
  assert.equal(mutatorKind("python3 - <<'PY'\nopen('a','w').write('x > y')\nPY"), "script");
  assert.equal(mutatorKind("cat >> notes.md <<'EOF'\nprettier is a formatter\nEOF"), "redirect");
  assert.equal(mutatorKind("echo done > out.txt"), "redirect");
});

test("excerpt shows the statement that names the file", () => {
  assert.equal(
    excerpt("cd /repo && npm test; sed -i '' 's/a/b/' src/a.ts && echo ok", "a.ts"),
    "sed -i '' 's/a/b/' src/a.ts && echo ok",
  );
  assert.equal(excerpt("python3 - <<'PY'\nprint(1)\nPY", "a.ts"), "python3 - <<'PY' …");
});

test("a writer's command line is kept whole, and a reader's is cut", () => {
  const body = "x".repeat(5000);
  const writer = `cat > a.txt <<'EOF'\n${body}\nEOF`;
  assert.equal(clipCommand(writer), writer);
  assert.equal(clipCommand(`rg ${body}`).length, 1000);
});

test("fileNames and isScratch pick out what a scratch script refers to", () => {
  assert.deepEqual(
    [...fileNames('p = "src/timer.ts"; open("/tmp/x/notes.md"); version 1.2', 10)],
    ["timer.ts", "notes.md"],
  );
  assert.equal(isScratch("/private/tmp/claude-502/s/1/scratchpad/patch1.py"), true);
  assert.equal(isScratch("/Users/me/code/app/src/a.ts"), false);
});

test("the index reads each transcript once, then only what was added", () => {
  const home = join(dir, "home");
  const project = join(home, "claude", "projects", "-work-app");
  mkdirSync(project, { recursive: true });
  const transcript = join(project, `${SESSION}.jsonl`);
  writeFileSync(
    transcript,
    `${prompt("2026-01-01T00:00:00Z", "start")}\n${edited("2026-01-01T00:00:01Z", "/work/app/a.ts")}\n`,
  );
  const roots = { claude: join(home, "claude"), codex: join(home, "codex"), cache: join(home, "cache") };
  const store = new Store(join(roots.cache, "index.sqlite"));
  try {
    const first = updateIndex(store, roots);
    assert.deepEqual([first.found, first.scanned, first.edits, first.prompts], [1, 1, 1, 1]);
    assert.equal(updateIndex(store, roots).scanned, 0);

    appendFileSync(
      transcript,
      `${edited("2026-01-01T00:00:05Z", "/work/app/a.ts")}\n${bash("2026-01-01T00:00:06Z", "sed -i '' 's/a/b/' a.ts")}\n`,
    );
    const third = updateIndex(store, roots);
    assert.deepEqual([third.scanned, third.edits, third.cmds], [1, 1, 1]);
    assert.equal(store.editsForPath("/work/app/a.ts").length, 2);
    assert.equal(store.counts().prompts, 1);
    // The second edit was read in a later run, and still links to the prompt of the first run.
    const [, later] = store.editsForPath("/work/app/a.ts");
    assert.equal(store.prompt(later!.sourceId, later!.promptSeq)?.text, "start");
    assert.deepEqual(
      store.writersMentioning("a.ts", Infinity).map((c) => c.kind),
      ["in-place edit"],
    );

    // A transcript that shrank was rewritten: its records are replaced, not doubled.
    writeFileSync(transcript, `${prompt("2026-01-01T00:00:00Z", "start over")}\n`);
    updateIndex(store, roots);
    assert.equal(store.editsForPath("/work/app/a.ts").length, 0);
    assert.equal(store.counts().prompts, 1);
    assert.equal(store.counts().cmds, 0);
  } finally {
    store.close();
  }
});

test("a command that names the file outranks the commands that only ran nearby", () => {
  const store = new Store(":memory:");
  try {
    const at = Date.parse("2026-01-01T00:10:00Z");
    const cmd = (seconds: number, command: string): CmdRec => ({
      sessionId: SESSION,
      ts: at - seconds * 1000,
      cwd: "/work/app",
      command,
      promptSeq: 0,
      model: null,
    });
    store.transaction(() =>
      store.apply(
        "/t/one.jsonl",
        "claude",
        1,
        1,
        {
          offset: 1,
          state: emptyState(),
          sessions: [],
          prompts: [],
          edits: [],
          cmds: [
            cmd(5, "npx prettier --write ."),
            cmd(20, "sed -i '' 's/a/b/' src/a.ts"),
            cmd(30, "rg -n TODO src/"),
            cmd(600, "sed -i '' 's/c/d/' src/a.ts"),
          ],
        },
        undefined,
      ),
    );
    // Only the command that names the file is shown, although the formatter ran closer to the write.
    assert.deepEqual(
      suspectsNear(store, "/work/app/src/a.ts", "/work/app", at).map((s) => [s.command, s.kind]),
      [["sed -i '' 's/a/b/' src/a.ts", "in-place edit"]],
    );
    // For a file that no command names, the commands that can write are listed, and the reader is not.
    assert.deepEqual(
      suspectsNear(store, "/work/app/src/b.ts", "/work/app", at).map((s) => s.kind),
      ["formatter", "in-place edit"],
    );
    // A command in another project is not a suspect.
    assert.deepEqual(suspectsNear(store, "/work/other/src/b.ts", "/work/other", at), []);
  } finally {
    store.close();
  }
});

test("an edit that the transcript records only as a call and a plain result is rebuilt from the call", () => {
  // A subagent's transcript has no patch. The model's side comes first in such a line, as in a real one.
  const call = (ts: string, id: string, name: string, input: object): string =>
    JSON.stringify({
      message: { model: "claude-test-2", content: [{ type: "tool_use", id, name, input }] },
      type: "assistant",
      ...base(ts),
    });
  const said = (ts: string, id: string, content: string, extra: object = {}): string =>
    JSON.stringify({
      ...base(ts),
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, ...extra }] },
    });
  const file = join(dir, "agent-plain.jsonl");
  const lines = [
    prompt("2026-01-01T00:00:00Z", "the brief"),
    call("2026-01-01T00:00:01Z", "w1", "Write", { file_path: "/w/a.ts", content: "one\ntwo\n" }),
    said("2026-01-01T00:00:02Z", "w1", "File created successfully at: /w/a.ts"),
    call("2026-01-01T00:00:03Z", "e1", "Edit", { file_path: "/w/a.ts", old_string: "two", new_string: "two\nthree" }),
    said("2026-01-01T00:00:04Z", "e1", "The file /w/a.ts has been updated successfully."),
    call("2026-01-01T00:00:05Z", "e2", "Edit", { file_path: "/w/a.ts", old_string: "nope", new_string: "never" }),
    said("2026-01-01T00:00:06Z", "e2", "String to replace not found in file.", { is_error: true }),
    call("2026-01-01T00:00:07Z", "w2", "Write", { file_path: "/w/a.ts", content: "one\nTWO\nthree\n" }),
    said("2026-01-01T00:00:08Z", "w2", "The file /w/a.ts has been updated successfully."),
    call("2026-01-01T00:00:09Z", "e3", "Edit", {
      file_path: "/w/b.ts",
      old_string: "x",
      new_string: "y",
      replace_all: true,
    }),
    said(
      "2026-01-01T00:00:10Z",
      "e3",
      "The file /w/b.ts has been updated. All occurrences were successfully replaced.",
    ),
    // A call whose result carries a patch is read from the patch, once.
    call("2026-01-01T00:00:11Z", "t2", "Edit", { file_path: "/work/app/old.ts", old_string: "a", new_string: "b" }),
    edited("2026-01-01T00:00:12Z", "/work/app/old.ts"),
    // This call has no result yet.
    call("2026-01-01T00:00:13Z", "w3", "Write", { file_path: "/w/late.ts", content: "late\n" }),
  ];
  writeFileSync(file, `${lines.join("\n")}\n`);
  const r = scanClaude(file, 0, null, "general-purpose");
  assert.deepEqual(
    r.edits.map((e) => [e.path, e.kind, e.tool, e.added, e.removed, e.loose === true, e.sub, e.model]),
    [
      ["/w/a.ts", "create", "Write", 2, 0, false, "general-purpose", "claude-test-2"],
      ["/w/a.ts", "update", "Edit", 1, 0, true, "general-purpose", "claude-test-2"],
      ["/w/a.ts", "update", "Write", 3, 0, false, "general-purpose", "claude-test-2"],
      ["/w/b.ts", "update", "Edit", 1, 1, true, "general-purpose", "claude-test-2"],
      ["/work/app/old.ts", "update", "Edit", 2, 1, false, "general-purpose", "claude-test-2"],
    ],
  );
  assert.deepEqual(r.edits[1]!.hunks, [{ oldStart: 1, newStart: 1, lines: [" two", "+three"] }]);
  assert.equal(r.edits[2]!.content, "one\nTWO\nthree\n");
  // One hunk for each place that a replace-all may have changed.
  assert.equal(r.edits[3]!.hunks!.length, 20);
  assert.equal(
    r.edits.every((e) => e.promptSeq === 1),
    true,
  );

  // The result of the last call arrives in a later run.
  appendFileSync(file, `${said("2026-01-01T00:00:14Z", "w3", "File created successfully at: /w/late.ts")}\n`);
  const later = scanClaude(file, r.offset, r.state, "general-purpose");
  assert.deepEqual(
    later.edits.map((e) => [e.path, e.kind]),
    [["/w/late.ts", "create"]],
  );
  assert.equal(later.state.pending, undefined);
});

test("an index of version 8 reads a transcript that is still there again, and keeps one that is gone", () => {
  const home = join(dir, "home-8");
  const project = join(home, "claude", "projects", "-work-app");
  mkdirSync(project, { recursive: true });
  const kept = join(project, `${SESSION}.jsonl`);
  const gone = join(project, "5e551000-0000-4000-8000-000000000002.jsonl");
  // A long command line with the program behind `then`. Version 8 took it for a reader and stored its first part.
  const long = `if true; then python3 - <<'PY'\n${"# padding\n".repeat(150)}open("a.ts", "w").write("x")\nPY\nfi`;
  writeFileSync(
    kept,
    `${prompt("2026-01-01T00:00:00Z", "start")}\n${bash("2026-01-01T00:00:01Z", long)}\n${bash("2026-01-01T00:00:02Z", "cat a.ts")}\n`,
  );
  writeFileSync(
    gone,
    `${prompt("2026-01-02T00:00:00Z", "other")}\n${edited("2026-01-02T00:00:01Z", "/work/app/b.ts")}\n`,
  );
  const roots = { claude: join(home, "claude"), codex: join(home, "codex"), cache: join(home, "cache") };
  const file = join(roots.cache, "index.sqlite");
  const first = new Store(file);
  updateIndex(first, roots);
  first.close();

  const db = new DatabaseSync(file);
  db.exec("UPDATE cmd SET kind = NULL, command = substr(command, 1, 1000); DELETE FROM mention WHERE kind = 0;");
  // Here version 8 took `cat` for a writer, and so remembered the file that it names.
  db.exec("UPDATE cmd SET kind = 'script' WHERE command LIKE 'cat %';");
  db.exec(
    "INSERT INTO mention(name, kind, ref_id, source_id) SELECT 'a.ts', 0, id, source_id FROM cmd WHERE kind = 'script';",
  );
  db.exec("ALTER TABLE prompt DROP COLUMN said;");
  db.exec("DROP INDEX edit_source; DROP INDEX cmd_source; PRAGMA user_version = 8;");
  db.close();
  rmSync(gone);

  const store = new Store(file);
  try {
    // Before the next update: the kind is worked out again from what is stored, and nothing is lost.
    // The name of the file was in the part that version 8 cut off, so the command is not found by it yet.
    assert.deepEqual(
      store.db
        .prepare("SELECT kind, length(command) AS n FROM cmd ORDER BY ts")
        .all()
        .map((r) => [r.kind, r.n]),
      [
        ["script", 1000],
        [null, 8],
      ],
    );
    assert.deepEqual(store.writersMentioning("a.ts", Infinity), []);
    assert.equal(store.editsForPath("/work/app/b.ts").length, 1);
    updateIndex(store, roots);
    assert.deepEqual(
      store.writersMentioning("a.ts", Infinity).map((c) => [c.kind, c.command.length]),
      [["script", long.length]],
    );
    assert.equal(store.counts().prompts, 2);
    assert.equal(store.editsForPath("/work/app/b.ts").length, 1);
    assert.equal(updateIndex(store, roots).scanned, 0);
    // Records are removed by their source when a transcript is read again. Both tables can find them.
    assert.deepEqual(
      store.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '%_source' ORDER BY name")
        .all()
        .map((r) => r.name),
      ["cmd_source", "edit_source", "mention_source"],
    );
  } finally {
    store.close();
  }
});

/** A line in which the agent speaks, in the order of keys that Claude Code writes. */
const says = (ts: string, text: string, model = "claude-test-1"): string =>
  JSON.stringify({
    message: { model, role: "assistant", content: [{ type: "text", text }] },
    type: "assistant",
    sessionId: SESSION,
    timestamp: ts,
  });

test("a short prompt keeps the question that it answers, also when the question came in an earlier run", () => {
  const file = join(dir, "answers.jsonl");
  writeFileSync(
    file,
    `${[
      prompt("2026-01-01T00:00:00Z", "start"),
      says("2026-01-01T00:00:01Z", "Working on it."),
      says("2026-01-01T00:00:02Z", "The tests pass.\n\nShall I add a chime for the tea?"),
      bash("2026-01-01T00:00:03Z", "ls"),
      prompt("2026-01-01T00:00:04Z", "yes"),
      // The agent has said nothing since the last prompt.
      prompt("2026-01-01T00:00:05Z", "go on"),
      says("2026-01-01T00:00:06Z", "Shall I stop the clock at zero?"),
      says("2026-01-01T00:00:07Z", "API error", "<synthetic>"),
      // The reader's buffer is used again after this line.
      bash("2026-01-01T00:00:07Z", "x".repeat(9 << 20)),
      prompt("2026-01-01T00:00:08Z", "ok"),
      says("2026-01-01T00:00:08Z", "Shall I go on with the next part?"),
      prompt("2026-01-01T00:00:08Z", "x".repeat(201)),
      says("2026-01-01T00:00:09Z", "Shall I commit?"),
    ].join("\n")}\n`,
  );
  const first = scanClaude(file, 0, null, null);
  assert.deepEqual(
    first.prompts.map((p) => p.said),
    [null, "Shall I add a chime for the tea?", null, "Shall I stop the clock at zero?", null],
  );
  appendFileSync(file, `${prompt("2026-01-01T00:00:10Z", "ok")}\n${prompt("2026-01-01T00:00:11Z", "go on")}\n`);
  const state = JSON.parse(JSON.stringify(first.state)) as typeof first.state;
  assert.deepEqual(
    scanClaude(file, first.offset, state, null).prompts.map((p) => p.said),
    ["Shall I commit?", null],
  );
  // A brief to a subagent answers nobody.
  assert.ok(scanClaude(file, 0, null, "helper").prompts.every((p) => p.said === null));
});

test("a Codex rollout keeps the question before a short prompt", () => {
  const file = join(dir, "rollout-2026-01-01T00-00-00-5e551000-0000-4000-8000-000000000003.jsonl");
  const item = (ts: string, type: string, text: string, kind: string): string =>
    JSON.stringify({
      timestamp: ts,
      type: "event_msg",
      payload: { type: "item_completed", item: { type, content: [{ type: kind, text }] } },
    });
  writeFileSync(
    file,
    `${[
      item("2026-01-01T00:00:01Z", "AgentMessage", "Done. Shall I push?", "Text"),
      item("2026-01-01T00:00:02Z", "UserMessage", "yes", "text"),
      item("2026-01-01T00:00:03Z", "AgentMessage", "Shall I tag the release?", "Text"),
      item("2026-01-01T00:00:04Z", "AgentMessage", "```\nv1\n```", "Text"),
      item("2026-01-01T00:00:05Z", "UserMessage", "ok", "text"),
    ].join("\n")}\n`,
  );
  assert.deepEqual(
    scanCodex(file, 0, null).prompts.map((p) => [p.text, p.said]),
    [
      ["yes", "Done. Shall I push?"],
      ["ok", null],
    ],
  );
});

test("an index of version 9 learns the questions, and keeps a session whose transcript is gone", () => {
  const home = join(dir, "home-9");
  const project = join(home, "claude", "projects", "-work-app");
  mkdirSync(project, { recursive: true });
  const gone = join(project, "5e551000-0000-4000-8000-000000000002.jsonl");
  writeFileSync(
    join(project, `${SESSION}.jsonl`),
    `${says("2026-01-01T00:00:00Z", "Shall I start?")}\n${prompt("2026-01-01T00:00:01Z", "yes")}\n`,
  );
  writeFileSync(gone, `${prompt("2026-01-02T00:00:00Z", "other")}\n`);
  const roots = { claude: join(home, "claude"), codex: join(home, "codex"), cache: join(home, "cache") };
  const file = join(roots.cache, "index.sqlite");
  const first = new Store(file);
  updateIndex(first, roots);
  first.close();
  const db = new DatabaseSync(file);
  db.exec("ALTER TABLE prompt DROP COLUMN said; PRAGMA user_version = 9;");
  db.close();
  rmSync(gone);

  const store = new Store(file);
  try {
    assert.equal(store.counts().prompts, 2);
    updateIndex(store, roots);
    const rows = store.db.prepare("SELECT text, said FROM prompt ORDER BY ts").all();
    assert.deepEqual(
      rows.map((r) => [r.text, r.said]),
      [
        ["yes", "Shall I start?"],
        ["other", null],
      ],
    );
    assert.equal(updateIndex(store, roots).scanned, 0);
  } finally {
    store.close();
  }
});

test("an index of a later version is left as it is", () => {
  const file = join(dir, "later", "index.sqlite");
  const first = new Store(file);
  first.db.exec("INSERT INTO prompt VALUES(1, 1, 's', 1, 'kept', NULL, NULL); PRAGMA user_version = 99;");
  first.close();
  assert.throws(() => new Store(file), /newer version of jaguk/);
  const db = new DatabaseSync(file);
  assert.equal(db.prepare("SELECT text FROM prompt").get()!.text, "kept");
  db.close();
});
