import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { blameFile, slideToGit } from "../src/attribute.ts";
import { addedLines, findRepo, status } from "../src/git.ts";
import { updateIndex } from "../src/indexer.ts";
import { makeHunks, parseUnifiedDiff, splitLines } from "../src/patch.ts";
import { replay } from "../src/replay.ts";
import type { Credit, ReplayEvent } from "../src/replay.ts";
import { scanClaude } from "../src/scan-claude.ts";
import { Store } from "../src/store.ts";
import { mutatorKind, mutatorKinds, redirectTargets } from "../src/suspects.ts";
import { emptyState } from "../src/types.ts";
import { parseWorktreeAdds } from "../src/worktrees.ts";
import type { CmdRec, EditRec } from "../src/types.ts";

/**
 * A wrong author is worse than no author.
 * Each test here is a case where a session was once named for a line that it did not write.
 */
const root = realpathSync(mkdtempSync(join(tmpdir(), "jaguk-precision-")));
after(() => rmSync(root, { recursive: true, force: true }));

const T0 = Date.parse("2026-03-01T10:00:00Z");
const minute = (n: number): number => T0 + n * 60_000;
let sources = 0;

function git(cwd: string, args: string[]): void {
  const r = spawnSync(
    "git",
    [
      "-C",
      cwd,
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    { encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
}

/** A directory with a file in it, the file written `at` minutes after the start. With `repo`, the directory is a git repository. */
function project(name: string, file: string, content: string, options: { repo?: boolean; at?: number } = {}): string {
  const dir = join(root, name);
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  if (options.repo) git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, file), content);
  const when = new Date(minute(options.at ?? 60));
  utimesSync(join(dir, file), when, when);
  return dir;
}

function record(
  store: Store,
  session: string,
  records: { cmds?: Array<Partial<CmdRec>>; edits?: Array<Partial<EditRec>> },
): void {
  const cmds: CmdRec[] = (records.cmds ?? []).map((c) => ({
    sessionId: session,
    ts: T0,
    cwd: "",
    command: "",
    promptSeq: 0,
    model: null,
    ...c,
  }));
  const edits: EditRec[] = (records.edits ?? []).map((e) => ({
    sessionId: session,
    sub: null,
    ts: T0,
    path: "",
    kind: "create",
    tool: "Write",
    promptSeq: 0,
    model: null,
    added: 0,
    removed: 0,
    hunks: null,
    content: null,
    ...e,
  }));
  store.transaction(() =>
    store.apply(
      `/t/${++sources}.jsonl`,
      "claude",
      1,
      1,
      { offset: 1, state: emptyState(), sessions: [], prompts: [], edits, cmds },
      undefined,
    ),
  );
}

const authors = (store: Store, path: string): Array<string | null> =>
  blameFile(store, path).lines.map((l) => l.edit?.sessionId ?? null);

test("a `>` inside quotes or inside an arrow is not a redirect", () => {
  assert.equal(mutatorKind('rg -n "export const done = items.filter((x) => x.done);" src/list.ts'), null);
  assert.equal(mutatorKind("rg 'a -> b' src/ | wc -l"), null);
  assert.equal(mutatorKind('test "$n" >= 3'), null);
  assert.deepEqual(redirectTargets('grep -n "a > b" src/a.ts > /tmp/out.txt 2>&1'), ["/tmp/out.txt"]);
  assert.deepEqual(redirectTargets('cat >> "$DIR/notes.md" <<EOF\nx > y\nEOF'), ["$DIR/notes.md"]);
  assert.deepEqual(redirectTargets("npm test > /dev/null 2>&1"), []);
  // One line often chains several commands, and each kind counts.
  assert.deepEqual(mutatorKinds("python3 /tmp/s/fix.py && npx prettier --write src/ && git status"), [
    "formatter",
    "script",
  ]);
});

test("a command that only reads or searches a file is not credited with its lines", () => {
  const line = "export const DEFAULT_MINUTES = 3;";
  const dir = project("reader", "timer.ts", `${line}\n`);
  const file = join(dir, "timer.ts");
  const store = new Store(":memory:");
  try {
    record(store, "reader", {
      cmds: [
        { ts: minute(1), cwd: dir, command: `python3 -c "print(open('${file}').read().count('${line}'))"` },
        { ts: minute(2), cwd: dir, command: `grep -n "${line}" ${file} > ${dir}/out.txt` },
        { ts: minute(3), cwd: dir, command: `rg -n "${line}" timer.ts` },
      ],
    });
    assert.deepEqual(authors(store, file), [null]);
    // The same text, written into the file by a here-document, is credited.
    record(store, "writer", { cmds: [{ ts: minute(4), cwd: dir, command: `cat > timer.ts <<'EOF'\n${line}\nEOF` }] });
    assert.deepEqual(authors(store, file), ["writer"]);
  } finally {
    store.close();
  }
});

test("a scratch note that quotes a file wrote nothing, and a scratch script counts once it was run", () => {
  const line = "export const DEFAULT_MINUTES = 3;";
  const dir = project("noted", "timer.ts", `${line}\n`);
  const file = join(dir, "timer.ts");
  const store = new Store(":memory:");
  try {
    record(store, "note-taker", {
      edits: [
        {
          ts: minute(1),
          path: "/private/tmp/claude-1/s/1/scratchpad/review-notes.md",
          content: `timer.ts has this line:\n${line}\n`,
        },
      ],
    });
    assert.deepEqual(authors(store, file), [null]);

    record(store, "patcher", {
      edits: [
        {
          ts: minute(2),
          path: "/private/tmp/claude-1/s/2/scratchpad/fix.py",
          content: `p = '${file}'\nopen(p, 'w').write("${line}\\n")\n`,
        },
      ],
    });
    // Written, and not run yet.
    assert.deepEqual(authors(store, file), [null]);
    record(store, "patcher", {
      cmds: [{ ts: minute(3), cwd: "/somewhere/else", command: "python3 /private/tmp/claude-1/s/2/scratchpad/fix.py" }],
    });
    assert.deepEqual(authors(store, file), ["patcher"]);
  } finally {
    store.close();
  }
});

test("a session in a directory whose name only starts like the repository is another project", () => {
  const content = '{\n  "name": "api",\n  "version": "1.0.0",\n  "private": true\n}\n';
  const dir = project("api", "package.json", content, { repo: true });
  const file = join(dir, "package.json");
  const heredoc =
    'cat > package.json <<\'EOF\'\n{\n  "name": "api-docs",\n  "version": "1.0.0",\n  "private": true\n}\nEOF';
  const store = new Store(":memory:");
  try {
    record(store, "docs", { cmds: [{ ts: minute(1), cwd: join(root, "api-docs"), command: heredoc }] });
    assert.deepEqual(authors(store, file), [null, null, null, null, null]);
    // The same command, run in a worktree of this repository, is credited: all but the line that differs.
    record(store, "tree", { cmds: [{ ts: minute(2), cwd: join(root, "api-worktrees", "fix"), command: heredoc }] });
    // The name line differs, and the "{" above it has no credited neighbour, so both stay open.
    assert.deepEqual(authors(store, file), [null, null, "tree", "tree", "tree"]);
  } finally {
    store.close();
  }
});

test("a removed directory counts as a worktree only where worktrees are put", () => {
  const content =
    "import { run } from './run';\nconst options = parse(process.argv);\nrun(options);\nexport default run;\n";
  const dir = project("app", "src/index.ts", content, { repo: true });
  const file = join(dir, "src/index.ts");
  const store = new Store(":memory:");
  try {
    record(store, "legacy", {
      edits: [{ ts: minute(1), path: join(root, "app-legacy-2019", "src/index.ts"), content }],
    });
    assert.deepEqual(authors(store, file), [null, null, null, null]);
    record(store, "tree", {
      edits: [{ ts: minute(2), path: join(root, "app-worktrees", "feature", "src/index.ts"), content }],
    });
    assert.deepEqual(authors(store, file), ["tree", "tree", "tree", "tree"]);
    assert.deepEqual(
      blameFile(store, file).lines.map((l) => l.evidence),
      ["elsewhere", "elsewhere", "elsewhere", "elsewhere"],
    );
  } finally {
    store.close();
  }
});

test("a file of the same name in a worktree must be mostly this file to count", () => {
  const dir = project(
    "mix",
    "src/index.ts",
    "const a = first();\nconst b = second();\nconst c = third();\nexport { a, b, c };\n",
    { repo: true },
  );
  const file = join(dir, "src/index.ts");
  const store = new Store(":memory:");
  try {
    // Twelve lines were written over there, and one of them is here.
    const other = [
      "const a = first();",
      ...Array.from({ length: 11 }, (_, i) => `const other${i} = something(${i});`),
    ].join("\n");
    record(store, "tree", {
      edits: [{ ts: minute(1), path: join(dir, ".claude/worktrees/x/src/index.ts"), content: `${other}\n` }],
    });
    assert.deepEqual(authors(store, file), [null, null, null, null]);
  } finally {
    store.close();
  }
});

test("an edit here is not outranked by a newer edit in another checkout", () => {
  const content = "one();\ntwo();\nthree();\nfour();\nfive();\n";
  const dir = project("owned", "src/index.ts", content, { repo: true });
  const file = join(dir, "src/index.ts");
  const store = new Store(":memory:");
  try {
    record(store, "owner", { edits: [{ ts: minute(1), path: file, content }] });
    record(store, "tree", {
      edits: [{ ts: minute(2), path: join(dir, ".worktrees/x/src/index.ts"), content: "one();\ntwo();\nthree();\n" }],
    });
    const fb = blameFile(store, file);
    assert.deepEqual(
      fb.lines.map((l) => [l.edit?.sessionId, l.evidence]),
      Array.from({ length: 5 }, () => ["owner", "exact"]),
    );
  } finally {
    store.close();
  }
});

test("a path through a symbolic link gets the same answer as the resolved path", () => {
  const content = "alpha();\nbeta();\n";
  const dir = project("linked", "src/a.ts", content, { repo: true });
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "add a"]);
  symlinkSync(dir, join(root, "link"));
  const store = new Store(":memory:");
  try {
    record(store, "tree", { edits: [{ ts: minute(1), path: join(dir, ".worktrees/x/src/a.ts"), content }] });
    const direct = blameFile(store, join(dir, "src/a.ts"));
    const through = blameFile(store, join(root, "link", "src/a.ts"));
    assert.equal(through.tracked, true);
    assert.deepEqual(
      through.lines.map((l) => [l.edit?.sessionId, l.evidence, l.sha]),
      direct.lines.map((l) => [l.edit?.sessionId, l.evidence, l.sha]),
    );
    assert.deepEqual(
      through.lines.map((l) => l.edit?.sessionId),
      ["tree", "tree"],
    );
  } finally {
    store.close();
  }
});

test("a changed line does not keep its author because its punctuation fell away", () => {
  const before = splitLines("a();\nb();\nc();\nd();\ne();\nf();\n");
  const wrote = splitLines("a();\nb();\nc();\nconst delay = wait(1, 0);\nd();\ne();\nf();\n");
  const edit: ReplayEvent = { id: 1, kind: "update", hunks: makeHunks(before, wrote), content: null, foreign: false };
  const now = splitLines("a();\nb();\nc();\nconst delay = wait(10);\nd();\ne();\nf();\n");
  assert.deepEqual(
    replay(now, [edit]).map((c) => c?.edit ?? null),
    [null, null, null, null, null, null, null],
  );
  // Spacing and a trailing comma are a formatter's business, and keep the author.
  const tidy = splitLines("a();\nb();\nc();\nconst delay = wait( 1,0 );\nd();\ne();\nf();\n");
  assert.deepEqual(
    replay(tidy, [edit]).map((c) => c?.evidence ?? null),
    [null, null, null, "restyled", null, null, null],
  );
});

test("a short line typed by hand is not given to an edit whose own short line is gone", () => {
  const before = splitLines("start();\nmiddle();\nend();\n");
  const wrote = splitLines("start();\nif (ready) {\n  go();\n  }\nmiddle();\nend();\n");
  const edit: ReplayEvent = { id: 1, kind: "update", hunks: makeHunks(before, wrote), content: null, foreign: false };
  // The block was rewritten by hand. Only a "}" with other spacing is left where the edit's "  }" was.
  const now = splitLines("start();\nwhile (waiting) {\n  poll();\n}\nmiddle();\nend();\n");
  assert.deepEqual(
    replay(now, [edit]).map((c) => c?.edit ?? null),
    [null, null, null, null, null, null],
  );
});

test("a diff with CRLF line ends matches a file with CRLF line ends", () => {
  const hunks = parseUnifiedDiff("@@ -1,2 +1,3 @@\r\n {\r\n+  x();\r\n }\r\n");
  assert.deepEqual(hunks, [{ oldStart: 1, newStart: 1, lines: [" {", "+  x();", " }"] }]);
  const credit = replay(splitLines("{\r\n  x();\r\n}\r\n"), [
    { id: 1, kind: "update", hunks, content: null, foreign: false },
  ]);
  assert.deepEqual(
    credit.map((c) => c?.evidence ?? null),
    [null, "exact", null],
  );
});

test("git output with a space in a name, and an added line that starts with ++, is read right", () => {
  const dir = project("names", "my file.txt", "one\ntwo\n", { repo: true });
  writeFileSync(join(dir, "plain.txt"), `${Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n")}\n`);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "first"]);
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
  lines.splice(2, 0, "++ v1;");
  lines.push("the last line");
  writeFileSync(join(dir, "plain.txt"), `${lines.join("\n")}\n`);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "second"]);
  const repo = findRepo(dir)!;
  assert.deepEqual([...addedLines(repo, "HEAD~1").keys()].sort(), ["my file.txt", "plain.txt"]);
  assert.deepEqual(addedLines(repo, "HEAD").get("plain.txt"), [3, 32]);

  // A rename that only the working tree knows is one entry, not two.
  spawnSync("mv", [join(dir, "plain.txt"), join(dir, "moved.txt")]);
  git(dir, ["add", "-N", "moved.txt"]);
  const entries = status(repo).map((e) => e.path);
  assert.equal(entries.includes("moved.txt"), true);
  assert.equal(
    entries.every((p) => ["moved.txt", "plain.txt"].includes(p)),
    true,
    entries.join(","),
  );
});

test("an edit has its model without a Bash call before it, and one record without a time does not stop the index", () => {
  const home = join(root, "home");
  const dir = join(home, "claude", "projects", "-p");
  mkdirSync(dir, { recursive: true });
  const base = (ts: string | undefined): object => ({
    sessionId: "s1",
    ...(ts ? { timestamp: ts } : {}),
    cwd: "/w",
    gitBranch: "main",
  });
  const result = (ts: string | undefined, path: string): string =>
    JSON.stringify({
      ...base(ts),
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] },
      toolUseResult: { type: "create", filePath: path, content: "x\n", structuredPatch: [] },
    });
  const assistant = (ts: string, content: object[]): string =>
    // The real order of keys: the message, with its model, comes first, and the time comes last.
    JSON.stringify({
      parentUuid: "p",
      isSidechain: false,
      message: { model: "claude-test-9", role: "assistant", content },
      type: "assistant",
      ...base(ts),
    });
  const file = join(dir, "s1.jsonl");
  writeFileSync(
    file,
    [
      JSON.stringify({ ...base("2026-01-01T00:00:00Z"), type: "user", message: { role: "user", content: "go" } }),
      assistant("2026-01-01T00:00:01Z", [{ type: "tool_use", id: "t", name: "Edit", input: { file_path: "/w/a.ts" } }]),
      result("2026-01-01T00:00:02Z", "/w/a.ts"),
      result(undefined, "/w/no-time.ts"),
      assistant("2026-01-01T00:09:00Z", [{ type: "text", text: "done" }]),
    ].join("\n") + "\n",
  );
  const r = scanClaude(file, 0, null, null);
  assert.deepEqual(
    r.edits.map((e) => [e.path, e.model]),
    [["/w/a.ts", "claude-test-9"]],
  );
  assert.equal(r.sessions[0]!.model, "claude-test-9");
  assert.equal(r.sessions[0]!.lastTs, Date.parse("2026-01-01T00:09:00Z"));

  const roots = { claude: join(home, "claude"), codex: join(home, "codex"), cache: join(home, "cache") };
  const store = new Store(":memory:");
  try {
    const stats = updateIndex(store, roots);
    assert.deepEqual([stats.scanned, stats.edits, stats.busy], [1, 1, false]);
  } finally {
    store.close();
  }
});

test("a patch script made by a here-document, or written in the same turn that runs it, counts once it ran", () => {
  const line = "export const STEEP_SECONDS = 180;";
  const scratch = "/private/tmp/claude-1/s/9/scratchpad";
  const store = new Store(":memory:");
  try {
    // The script is made with `cat >`, so its text is in a command, and a later command runs it.
    const one = project("heredoc", "tea.ts", `${line}\n`);
    const make = `cat > ${scratch}/steep.py <<'PY'\nopen('${join(one, "tea.ts")}', 'w').write("${line}\\n")\nPY`;
    record(store, "maker", { cmds: [{ ts: minute(1), cwd: "/elsewhere", command: make }] });
    assert.deepEqual(authors(store, join(one, "tea.ts")), [null]);
    record(store, "maker", { cmds: [{ ts: minute(2), cwd: "/elsewhere", command: `python3 ${scratch}/steep.py` }] });
    assert.deepEqual(authors(store, join(one, "tea.ts")), ["maker"]);

    // One turn asks for the write and for the run. The run is stamped a second before the write finishes.
    const two = project("same-turn", "tea.ts", `${line}\n`);
    record(store, "turn", {
      edits: [
        {
          ts: minute(5),
          path: `${scratch}/turn.py`,
          content: `open('${join(two, "tea.ts")}', 'w').write("${line}\\n")\n`,
        },
      ],
      cmds: [{ ts: minute(5) - 1000, cwd: "/elsewhere", command: `python3 ${scratch}/turn.py && echo done` }],
    });
    assert.deepEqual(authors(store, join(two, "tea.ts")), ["turn"]);
  } finally {
    store.close();
  }
});

test("a short line with other spacing keeps its author only between lines that also match", () => {
  const create: ReplayEvent = {
    id: 1,
    kind: "create",
    hunks: null,
    content: "if (a) {\n  one();\n  }\nend();\n",
    foreign: false,
  };
  // The block was rewritten by hand: the "}" is where it was, with other spacing, and its neighbour above is new.
  const rewritten = splitLines("while (b) {\n  two();\n}\nend();\n");
  assert.deepEqual(
    replay(rewritten, [create]).map((c) => c?.edit ?? null),
    [null, null, null, 1],
  );
  // A formatter moved the same "}" and left its neighbours: it is still the written line.
  const formatted = splitLines("if (a) {\n  one();\n}\nend();\n");
  assert.deepEqual(
    replay(formatted, [create]).map((c) => c?.evidence ?? null),
    ["exact", "exact", "restyled", "exact"],
  );
});

test("a command that named a script long before the script existed did not run it", () => {
  const line = "export const STEEP_SECONDS = 180;";
  const scratch = "/private/tmp/claude-1/s/8/scratchpad";
  const dir = project("too-early", "tea.ts", `${line}\n`);
  const store = new Store(":memory:");
  try {
    record(store, "early", {
      cmds: [{ ts: minute(1), cwd: "/elsewhere", command: `python3 ${scratch}/later.py` }],
      edits: [
        {
          ts: minute(20),
          path: `${scratch}/later.py`,
          content: `open('${join(dir, "tea.ts")}', 'w').write("${line}\\n")\n`,
        },
      ],
    });
    assert.deepEqual(authors(store, join(dir, "tea.ts")), [null]);
  } finally {
    store.close();
  }
});

test("an edit rebuilt from a call is found in the file, also when its strings are parts of lines", () => {
  const dir = project(
    "loose",
    "cart.ts",
    "const tax = 0.1;\n  const total = price * quantity * (1 + tax);\nexport { total };\n",
  );
  const file = join(dir, "cart.ts");
  const store = new Store(":memory:");
  try {
    // The call replaced `price * count` with `price * quantity`, in the middle of a line.
    record(store, "sub", {
      edits: [
        {
          ts: minute(1),
          path: file,
          kind: "update",
          tool: "Edit",
          hunks: makeHunks(["price * count"], ["price * quantity"]),
          loose: true,
        },
      ],
    });
    assert.deepEqual(authors(store, file), [null, "sub", null]);
    // A string that no line holds, or that several lines hold, gives nothing.
    record(store, "other", {
      edits: [
        { ts: minute(2), path: file, kind: "update", tool: "Edit", hunks: makeHunks(["a"], ["const"]), loose: true },
      ],
    });
    assert.deepEqual(authors(store, file), [null, "sub", null]);
  } finally {
    store.close();
  }
});

test("a rewrite of a whole file is given only the lines that no earlier edit explains", () => {
  const first = "alpha();\nbeta();\ngamma();\n";
  const second = "alpha();\nbeta(2);\ngamma();\ndelta();\n";
  const dir = project("rewritten", "steps.ts", second);
  const file = join(dir, "steps.ts");
  const store = new Store(":memory:");
  try {
    record(store, "author", { edits: [{ ts: minute(1), path: file, kind: "create", content: first }] });
    record(store, "rewriter", {
      edits: [{ ts: minute(2), path: file, kind: "update", tool: "Write", content: second }],
    });
    assert.deepEqual(authors(store, file), ["author", "rewriter", "author", "rewriter"]);
  } finally {
    store.close();
  }
});

test("git worktree add is read from a command line, with the names it gives its directories", () => {
  assert.deepEqual(parseWorktreeAdds("git worktree add ../app-fix -b fix/x", "/code/app"), [
    { path: "/code/app-fix", from: "/code/app" },
  ]);
  assert.deepEqual(
    parseWorktreeAdds("git -C /code/app worktree add -b fix/x /code/app-fix origin/main 2>&1 | tail -1", "/somewhere"),
    [{ path: "/code/app-fix", from: "/code/app" }],
  );
  assert.deepEqual(
    parseWorktreeAdds(
      "set -e\nR=/code/app\nW=$R-fix\nB=fix/x\ngit -C $R worktree add -b $B $W origin/main || exit 1",
      "/somewhere",
    ),
    [{ path: "/code/app-fix", from: "/code/app" }],
  );
  // A path that depends on something outside the command line is not guessed.
  assert.deepEqual(parseWorktreeAdds('git -C "$REPO" worktree add "$WT"', "/code/app"), []);
  assert.deepEqual(parseWorktreeAdds("git worktree list && git worktree remove ../app-fix", "/code/app"), []);
});

test("a removed sibling directory is a worktree when a session on record made it one", () => {
  const content =
    "import { open } from './shop';\nconst till = open(process.env.TILL);\ntill.count();\nexport default till;\n";
  const dir = project("shop", "src/index.ts", content, { repo: true });
  const file = join(dir, "src/index.ts");
  const store = new Store(":memory:");
  try {
    // Two removed directories hold a file with this text. Only one of them was made from this repository.
    record(store, "neighbour", { edits: [{ ts: minute(1), path: join(root, "shop-admin", "src/index.ts"), content }] });
    assert.deepEqual(authors(store, file), [null, null, null, null]);
    record(store, "tree", {
      cmds: [
        {
          ts: minute(2),
          cwd: "/elsewhere",
          command: `git -C ${dir} worktree add -b fix/till ${join(root, "shop-fix-till")} origin/main`,
        },
      ],
      edits: [{ ts: minute(3), path: join(root, "shop-fix-till", "src/index.ts"), content }],
    });
    assert.deepEqual(authors(store, file), ["tree", "tree", "tree", "tree"]);
  } finally {
    store.close();
  }
});

test("a command is credited only when it can put its text into this file", () => {
  const line = "export const DEFAULT_MINUTES = 3;";
  const dir = project("writers", "src/timer.ts", `${line}\n`, { repo: true });
  const file = join(dir, "src/timer.ts");
  const scratch = "/private/tmp/claude-1/s/7/scratchpad";
  const store = new Store(":memory:");
  const tried = (session: string, command: string, edits: Array<Partial<EditRec>> = []): Array<string | null> => {
    record(store, session, { cmds: [{ ts: minute(10), cwd: dir, command }], edits });
    return authors(store, file);
  };
  try {
    // A file of the same name somewhere else.
    assert.deepEqual(
      tried("elsewhere", `mkdir -p /tmp/repro/src && cat > /tmp/repro/src/timer.ts <<'EOF'\n${line}\nEOF`),
      [null],
    );
    // An in-place edit of another file, then a search of this one.
    assert.deepEqual(tried("other-file", `sed -i '' 's/a/b/' src/other.ts && grep -nF '${line}' src/timer.ts`), [null]);
    // Scripts that read the file and write to the terminal.
    assert.deepEqual(
      tried(
        "node-reader",
        `node -e "const s = require('fs').readFileSync('src/timer.ts', 'utf8'); process.stdout.write(String(s.includes('${line}')))"`,
      ),
      [null],
    );
    assert.deepEqual(
      tried(
        "py-reader",
        `python3 -c "import sys; sys.stdout.write(str(open('src/timer.ts').read().count('${line}')))"`,
      ),
      [null],
    );
    // A note that quotes the line, copied to another place and then removed.
    const note = [{ ts: minute(8), path: `${scratch}/review-notes.md`, content: `timer.ts says:\n${line}\n` }];
    assert.deepEqual(
      tried("reviewer", `cp ${scratch}/review-notes.md docs/review.md && rm ${scratch}/review-notes.md`, note),
      [null],
    );
  } finally {
    store.close();
  }
});

test("the ways a session really writes through the shell are credited", () => {
  const line = "export const DEFAULT_MINUTES = 3;";
  const scratch = "/private/tmp/claude-1/s/6/scratchpad";
  const cases: Array<
    [string, (file: string, dir: string) => { cwd: string; command: string; edits?: Array<Partial<EditRec>> }]
  > = [
    [
      "redirect after the here-document word",
      (_f, dir) => ({ cwd: dir, command: `cat <<'EOF' > src/timer.ts\n${line}\nEOF` }),
    ],
    ["tee", (_f, dir) => ({ cwd: dir, command: `echo '${line}' | tee -a src/timer.ts` })],
    [
      "print into an opened file",
      (_f, dir) => ({
        cwd: dir,
        command: `python3 - <<'PY'\nwith open("src/timer.ts", "a") as f:\n    print("${line}", file=f)\nPY`,
      }),
    ],
    [
      "cd into the checkout first",
      (_f, dir) => ({
        cwd: dirname(dir),
        command: `cd ${dir} && python3 - <<'PY'\nopen("src/timer.ts", "w").write("${line}\\n")\nPY`,
      }),
    ],
    [
      "a script made and run on one command line",
      (file) => ({
        cwd: "/elsewhere",
        command: `cat > ${scratch}/one.py <<'PY'\nopen('${file}', 'w').write("${line}\\n")\nPY\npython3 ${scratch}/one.py`,
      }),
    ],
    [
      "a script made and run on a line that also writes another file",
      (file) => ({
        cwd: "/elsewhere",
        command: `cat > ${scratch}/two.py <<'PY'\nopen('${file}', 'w').write("${line}\\n")\nPY\necho started > ${file}.log\npython3 ${scratch}/two.py`,
      }),
    ],
    [
      "a script that is given a scratch file to write from",
      (file) => ({
        cwd: "/elsewhere",
        command: `python3 ${scratch}/apply.py ${scratch}/lines.txt`,
        edits: [
          { ts: minute(8), path: `${scratch}/lines.txt`, content: `${line}\n` },
          {
            ts: minute(9),
            path: `${scratch}/apply.py`,
            content: `import sys\nopen('${file}', 'w').write(open(sys.argv[1]).read())\n`,
          },
        ],
      }),
    ],
    [
      "a scratch file copied into place",
      (file) => ({
        cwd: "/elsewhere",
        command: `cp ${scratch}/timer.ts ${file}`,
        edits: [{ ts: minute(9), path: `${scratch}/timer.ts`, content: `${line}\n` }],
      }),
    ],
    [
      "a shell script that redirects",
      (_f, dir) => ({
        cwd: dir,
        command: `bash ${scratch}/gen.sh`,
        edits: [{ ts: minute(9), path: `${scratch}/gen.sh`, content: `cat > src/timer.ts <<'EOF'\n${line}\nEOF\n` }],
      }),
    ],
  ];
  cases.forEach(([what, make], i) => {
    const dir = project(`real-${i}`, "src/timer.ts", `${line}\n`, { repo: true });
    const file = join(dir, "src/timer.ts");
    const store = new Store(":memory:");
    try {
      const { cwd, command, edits } = make(file, dir);
      record(store, "writer", { cmds: [{ ts: minute(10), cwd, command }], edits });
      assert.deepEqual(authors(store, file), ["writer"], what);
    } finally {
      store.close();
    }
  });
});

test("a script must hold the whole line, not a text that the line is part of", () => {
  const dir = project("tokens", "src/limits.ts", "export const retries = 3;\n", { repo: true });
  const file = join(dir, "src/limits.ts");
  const store = new Store(":memory:");
  try {
    record(store, "longer", {
      cmds: [
        {
          ts: minute(10),
          cwd: dir,
          command: "cat > src/limits.ts <<'EOF'\nexport const retries = 30;\nreexport const retries = 3;\nEOF",
        },
      ],
    });
    assert.deepEqual(authors(store, file), [null]);
  } finally {
    store.close();
  }
});

test("a worktree directory of another repository with the same name is not this one's", () => {
  const content = "import { serve } from './serve';\nconst port = Number(process.env.PORT);\nserve(port);\n";
  const dir = project("personal/api", "src/index.ts", content, { repo: true });
  const file = join(dir, "src/index.ts");
  const store = new Store(":memory:");
  try {
    record(store, "work", {
      edits: [{ ts: minute(1), path: join(root, "work/api-worktrees/feature/src/index.ts"), content }],
    });
    assert.deepEqual(authors(store, file), [null, null, null]);
    record(store, "mine", {
      edits: [{ ts: minute(2), path: join(root, "personal/api-worktrees/feature/src/index.ts"), content }],
    });
    assert.deepEqual(authors(store, file), ["mine", "mine", "mine"]);
  } finally {
    store.close();
  }
});

test("a removed line that starts with -- and an added line that starts with ++ are not file headers", () => {
  const dir = project(
    "sql",
    "q.sql",
    `-- old comment\n${Array.from({ length: 30 }, (_, i) => `select ${i};`).join("\n")}\n`,
    { repo: true },
  );
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "first"]);
  const lines = ["++ new marker", ...Array.from({ length: 30 }, (_, i) => `select ${i};`)];
  lines.splice(21, 0, "select 'added';");
  writeFileSync(join(dir, "q.sql"), `${lines.join("\n")}\n`);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "second"]);
  assert.deepEqual(addedLines(findRepo(dir)!, "HEAD").get("q.sql"), [1, 22]);
});

test("a script that writes a file of this name from another project's directory is not credited", () => {
  const line = "export const DEFAULT_MINUTES = 3;";
  const dir = project("here", "src/timer.ts", `${line}\n`, { repo: true });
  const file = join(dir, "src/timer.ts");
  const store = new Store(":memory:");
  try {
    // The path in the script is relative, so only the directory that the command ran in says which file it means.
    const command = `python3 - <<'PY'\nopen("src/timer.ts", "w").write("${line}\\n")\nPY`;
    record(store, "there", { cmds: [{ ts: minute(10), cwd: join(root, "there"), command }] });
    assert.deepEqual(authors(store, file), [null]);
    record(store, "here", { cmds: [{ ts: minute(11), cwd: dir, command }] });
    assert.deepEqual(authors(store, file), ["here"]);
  } finally {
    store.close();
  }

  // A full path in the script says which file it means, wherever the command ran.
  const write = (path: string): string => `python3 - <<'PY'\nopen("${path}", "w").write("${line}\\n")\nPY`;
  const store2 = new Store(":memory:");
  try {
    record(store2, "elsewhere", {
      cmds: [{ ts: minute(10), cwd: dir, command: write(join(root, "there", "src/timer.ts")) }],
    });
    assert.deepEqual(authors(store2, file), [null]);
    record(store2, "by-path", { cmds: [{ ts: minute(11), cwd: join(root, "there"), command: write(file) }] });
    assert.deepEqual(authors(store2, file), ["by-path"]);
  } finally {
    store2.close();
  }

  // A script that goes to a directory by its full path writes its relative names there, wherever the command ran.
  // Where it goes to a directory that only the script knows, a relative name says nothing.
  const go = (to: string): string =>
    `python3 - <<'PY'\nimport os\nos.chdir(${to})\nopen("src/timer.ts", "w").write("${line}\\n")\nPY`;
  const store3 = new Store(":memory:");
  try {
    record(store3, "variable", { cmds: [{ ts: minute(10), cwd: dir, command: go("target") }] });
    record(store3, "other", { cmds: [{ ts: minute(11), cwd: dir, command: go(`"${join(root, "there")}"`) }] });
    assert.deepEqual(authors(store3, file), [null]);
    record(store3, "moved", { cmds: [{ ts: minute(12), cwd: join(root, "there"), command: go(`"${dir}"`) }] });
    assert.deepEqual(authors(store3, file), ["moved"]);
  } finally {
    store3.close();
  }

  // A name joined to this checkout's directory is this file. A scratch file given to a script that writes
  // something else, and does not name this file, is not what went into this file.
  const scratch = "/private/tmp/claude-1/s/7/scratchpad";
  const store4 = new Store(":memory:");
  try {
    record(store4, "checker", {
      edits: [
        { ts: minute(8), path: `${scratch}/expected.txt`, content: `${line}\n` },
        {
          ts: minute(9),
          path: `${scratch}/compare.py`,
          content: `import json, sys\njson.dump(open(sys.argv[1]).read() == open(sys.argv[2]).read(), open("/tmp/report.json", "w"))\n`,
        },
      ],
      cmds: [
        { ts: minute(10), cwd: dir, command: `python3 ${scratch}/compare.py ${scratch}/expected.txt src/timer.ts` },
      ],
    });
    assert.deepEqual(authors(store4, file), [null]);
    const joined = `python3 - <<'PY'\nimport os\nopen(os.path.join("${dir}", "src/timer.ts"), "w").write("${line}\\n")\nPY`;
    record(store4, "joined", { cmds: [{ ts: minute(11), cwd: join(root, "there"), command: joined }] });
    assert.deepEqual(authors(store4, file), ["joined"]);
  } finally {
    store4.close();
  }
});

test("a rewrite with no record of the file before it is not given the lines that were already there", () => {
  const six = Array.from({ length: 6 }, (_, i) => `export const older${i} = ${i};`).join("\n");
  const now = `${six}\nexport const newer = 7;\n`;

  // In a repository, the commit dates the six lines before the write. The seventh is in no revision, and with no older
  // record of the file nothing says whether the write brought it or a person typed it just before.
  const dir = project("dated-by-commit", "src/values.ts", `${six}\n`, { repo: true });
  const file = join(dir, "src/values.ts");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "by hand"]);
  writeFileSync(file, now);
  const store = new Store(":memory:");
  try {
    // The commit is stamped with the time of this test run, so the write is put an hour after it.
    record(store, "sub", {
      edits: [{ ts: Date.now() + 3_600_000, path: file, kind: "update", tool: "Write", content: now }],
    });
    assert.deepEqual(authors(store, file), [null, null, null, null, null, null, null]);
    // With an older record of the whole file, the seventh line is new.
    record(store, "nobody", { edits: [{ ts: minute(-10), path: file, kind: "create", content: `${six}\n` }] });
    assert.deepEqual(authors(store, file).slice(6), ["sub"]);
  } finally {
    store.close();
  }

  // Without a repository and without an older record, nothing says which lines are new.
  const bare = project("dated-by-nothing", "values.ts", now);
  const store2 = new Store(":memory:");
  try {
    record(store2, "sub", {
      edits: [{ ts: minute(30), path: join(bare, "values.ts"), kind: "update", tool: "Write", content: now }],
    });
    assert.deepEqual(authors(store2, join(bare, "values.ts")), [null, null, null, null, null, null, null]);
  } finally {
    store2.close();
  }
});

test("a file of this name written where the directory cannot be known is not this file", () => {
  const body = '{\n  "compilerOptions": {\n    "strict": true,\n    "target": "es2024"\n  }\n}\n';
  const dir = project("unknown-dir", "tsconfig.json", body, { repo: true });
  const file = join(dir, "tsconfig.json");
  const doc = `<<'EOF'\n${body}EOF`;
  const commands = [
    `cd "$(mktemp -d)" && cat > tsconfig.json ${doc}`,
    `cat > ~/scratch/tsconfig.json ${doc}`,
    `D=$(mktemp -d); cat > "$D/tsconfig.json" ${doc}`,
    `cat > "$TMPDIR/repro/tsconfig.json" ${doc}`,
    `pushd /tmp/repro && cat > tsconfig.json ${doc}`,
    `python3 - <<'PY'\nimport os, tempfile\nopen(os.path.join(tempfile.mkdtemp(), "tsconfig.json"), "w").write("""${body}""")\nPY`,
    // A `cd` behind a word of the shell's grammar, or with `--`, is still a `cd`.
    `if cd /tmp/repro; then\n  cat > tsconfig.json ${doc}\nfi`,
    `{ cd /tmp/repro; cat > tsconfig.json ${doc}\n}`,
    `for d in /tmp/repro-a /tmp/repro-b; do cd $d; cat > tsconfig.json ${doc}\ndone`,
    `cd -- /tmp/repro && cat > tsconfig.json ${doc}`,
    `builtin cd /tmp/repro && cat > tsconfig.json ${doc}`,
    "D=`mktemp -d`; cd $D; cat > tsconfig.json " + doc,
    `ls | xargs cd; cat > tsconfig.json ${doc}`,
    // A script that holds the temporary directory in a name, or goes to another directory.
    `python3 - <<'PY'\nimport os, tempfile\nd = tempfile.mkdtemp()\nopen(os.path.join(d, "tsconfig.json"), "w").write("""${body}""")\nPY`,
    `python3 - <<'PY'\nimport os\nos.chdir("/tmp/repro")\nopen("tsconfig.json", "w").write("""${body}""")\nPY`,
    `node - <<'JS'\nprocess.chdir("/tmp/repro");\nrequire("fs").writeFileSync("tsconfig.json", ${JSON.stringify(body)});\nJS`,
    `python3 - <<'PY'\nimport tempfile\nd = tempfile.mkdtemp()\nopen(f"{d}/tsconfig.json", "w").write("""${body}""")\nPY`,
    // The same, written on one line, with the function imported, or after a first move into the repository.
    `python3 -c "import os; os.chdir('/tmp/repro'); open('tsconfig.json', 'w').write('''${body}''')"`,
    `python3 - <<'PY'\nfrom os import chdir\nchdir("/tmp/repro")\nopen("tsconfig.json", "w").write("""${body}""")\nPY`,
    `python3 - <<'PY'\nimport os\nos.chdir("${dir}")\nos.chdir("/tmp/repro")\nopen("tsconfig.json", "w").write("""${body}""")\nPY`,
    // A name joined to another directory on its line.
    `python3 - <<'PY'\nimport os\nopen(os.path.join("/tmp/repro", "tsconfig.json"), "w").write("""${body}""")\nPY`,
    `python3 - <<'PY'\nfrom pathlib import Path\n(Path("/tmp/repro") / "tsconfig.json").write_text("""${body}""")\nPY`,
    `node - <<'JS'\nrequire("fs").writeFileSync(require("path").join("/tmp/repro", "tsconfig.json"), ${JSON.stringify(body)});\nJS`,
    // A command inside the text of a note is text.
    `cat > /tmp/notes.md <<'END-NOTE'\nRestore the default with:\ncat > tsconfig.json ${doc}\nEND-NOTE`,
    `cat > /tmp/notes.md <<\\END2\ncat > tsconfig.json ${doc}\nEND2`,
    `cat > /tmp/notes.md <<9\ncat > tsconfig.json ${doc}\n9`,
  ];
  for (const command of commands) {
    const store = new Store(":memory:");
    try {
      record(store, "repro", { cmds: [{ ts: minute(10), cwd: dir, command }] });
      assert.deepEqual(authors(store, file), [null, null, null, null, null, null], command.slice(0, 40));
    } finally {
      store.close();
    }
  }
});

test("a rewrite of a file keeps to the lines that it added, and a patch to the lines that it adds", () => {
  const six = Array.from({ length: 6 }, (_, i) => `export const kept${i} = ${i};`).join("\n");
  const dir = project("kept", "src/values.ts", `${six}\nexport const added = 7;\n`, { repo: true });
  const file = join(dir, "src/values.ts");
  writeFileSync(file, `${six}\n`);
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "user.name=T", "commit", "-q", "-m", "by hand", "--date", new Date(minute(0)).toISOString()]);
  writeFileSync(file, `${six}\nexport const added = 7;\n`);
  const store = new Store(":memory:");
  try {
    // The commit above is stamped now, long after the write below, so the six lines are dated by an older record too.
    record(store, "nobody", { edits: [{ ts: minute(-10), path: file, kind: "create", content: `${six}\n` }] });
    record(store, "sub", {
      edits: [
        { ts: minute(60), path: file, kind: "update", tool: "Write", content: `${six}\nexport const added = 7;\n` },
      ],
    });
    assert.deepEqual(authors(store, file).slice(6), ["sub"]);
    assert.equal(authors(store, file).slice(0, 6).includes("sub"), false);
  } finally {
    store.close();
  }

  // A patch that is applied brings its added lines. Its context lines were typed by someone else.
  const typed =
    "function start() {\n  const typedByHand = readClock();\n  logStart(typedByHand);\n  return typedByHand;\n}\n";
  const dir2 = project("patched", "src/start.ts", typed, { repo: true });
  const patch =
    "--- a/src/start.ts\n+++ b/src/start.ts\n@@ -1,4 +1,5 @@\n function start() {\n   const typedByHand = readClock();\n+  logStart(typedByHand);\n   return typedByHand;\n }\n";
  const scratch = "/private/tmp/claude-1/s/5/scratchpad";
  const store2 = new Store(":memory:");
  try {
    record(store2, "patcher", {
      edits: [{ ts: minute(9), path: `${scratch}/fix.patch`, content: patch }],
      cmds: [{ ts: minute(10), cwd: dir2, command: `git apply ${scratch}/fix.patch` }],
    });
    assert.deepEqual(authors(store2, join(dir2, "src/start.ts")), [null, null, "patcher", null, null]);
  } finally {
    store2.close();
  }
});

test("a short part of a line does not move a line to the edit that held the part", () => {
  const dir = project("part", "src/wait.ts", "const start = now();\nconst timeout = 30;\nrun(start);\n");
  const file = join(dir, "src/wait.ts");
  const store = new Store(":memory:");
  try {
    record(store, "first", {
      edits: [
        {
          ts: minute(1),
          path: file,
          kind: "create",
          content: "const start = now();\nconst timeout = 30;\nrun(start);\n",
        },
      ],
    });
    // A later call changed "in" to "out" in a line that is gone. "out" is in the timeout line only by chance.
    record(store, "second", {
      edits: [
        { ts: minute(2), path: file, kind: "update", tool: "Edit", hunks: makeHunks(["in"], ["out"]), loose: true },
      ],
    });
    assert.deepEqual(authors(store, file), ["first", "first", "first"]);
  } finally {
    store.close();
  }
});

test("a worktree made after cd to another repository is not this repository's", () => {
  assert.deepEqual(parseWorktreeAdds("cd /code/other && git worktree add /code/wt-fix -b fix", "/code/app"), [
    { path: "/code/wt-fix", from: "/code/other" },
  ]);
  assert.deepEqual(parseWorktreeAdds('cd "$SOMEWHERE" && git worktree add ../wt', "/code/app"), []);
  const content = "import { boot } from './boot';\nconst app = boot(process.argv);\napp.listen();\n";
  const dir = project("mine", "src/index.ts", content, { repo: true });
  const store = new Store(":memory:");
  try {
    record(store, "other", {
      cmds: [
        {
          ts: minute(1),
          cwd: dir,
          command: `cd ${join(root, "theirs")} && git worktree add ${join(root, "wt-fix")} -b fix`,
        },
      ],
      edits: [{ ts: minute(2), path: join(root, "wt-fix", "src/index.ts"), content }],
    });
    assert.deepEqual(authors(store, join(dir, "src/index.ts")), [null, null, null]);
  } finally {
    store.close();
  }
});

test("a line that a command only looked for is not a line that it wrote", () => {
  const typed = "const typedByHand = readClock();";
  const added = "const addedByScript = typedByHand + 1;";
  const dir = project("looked-for", "src/timer.ts", `${typed}\n${added}\n`, { repo: true });
  const store = new Store(":memory:");
  try {
    // The script holds the first line twice: as what it looks for, and as what it puts back.
    const command = `python3 - <<'PY'\np = "src/timer.ts"\ns = open(p).read()\ns = s.replace("${typed}\\n", "${typed}\\n${added}\\n")\nopen(p, "w").write(s)\nPY`;
    record(store, "patcher", { cmds: [{ ts: minute(10), cwd: dir, command }] });
    assert.deepEqual(authors(store, join(dir, "src/timer.ts")), [null, "patcher"]);
  } finally {
    store.close();
  }

  // `grep` reads. What it looked for is not what `sed` wrote on the same line.
  const start = "export function startTimer(minutes: number): void {}";
  const dir2 = project("searched", "src/timer.ts", `export const DEFAULT_MINUTES = 4;\n${start}\n`, { repo: true });
  const store2 = new Store(":memory:");
  try {
    const command = `sed -i '' 's/DEFAULT_MINUTES = 3/DEFAULT_MINUTES = 4/' src/timer.ts && grep -nF '${start}' src/timer.ts`;
    record(store2, "searcher", { cmds: [{ ts: minute(10), cwd: dir2, command }] });
    assert.deepEqual(authors(store2, join(dir2, "src/timer.ts")), [null, null]);
  } finally {
    store2.close();
  }

  // `sed` changed another file in place. That this file is named later on the line does not make it the one.
  const fixed = "export const DEFAULT_SECONDS = 180;";
  const dir4 = project("in-place", "src/timer.ts", `${fixed}\n`, { repo: true });
  const store4 = new Store(":memory:");
  try {
    const sed = (target: string): string => `sed -i '' 's/^.*SECONDS.*$/${fixed}/' ${target} && cat src/timer.ts`;
    record(store4, "elsewhere", { cmds: [{ ts: minute(10), cwd: dir4, command: sed("src/clock.ts") }] });
    assert.deepEqual(authors(store4, join(dir4, "src/timer.ts")), [null]);
    record(store4, "here", { cmds: [{ ts: minute(11), cwd: dir4, command: sed("src/timer.ts") }] });
    assert.deepEqual(authors(store4, join(dir4, "src/timer.ts")), ["here"]);
  } finally {
    store4.close();
  }

  // What comes through a pipe from `grep` is another file's text. From `echo`, it is the command's own.
  const dir3 = project("piped", "src/timer.ts", `${start}\n`, { repo: true });
  const store3 = new Store(":memory:");
  try {
    record(store3, "copier", {
      cmds: [{ ts: minute(10), cwd: dir3, command: `grep -hF '${start}' ../other/src/*.ts | tee src/timer.ts` }],
    });
    assert.deepEqual(authors(store3, join(dir3, "src/timer.ts")), [null]);
    record(store3, "writer", { cmds: [{ ts: minute(11), cwd: dir3, command: `echo '${start}' | tee src/timer.ts` }] });
    assert.deepEqual(authors(store3, join(dir3, "src/timer.ts")), ["writer"]);
  } finally {
    store3.close();
  }
});

test("a block that an edit's patch and git cut out differently is credited where git shows it", () => {
  const one = ["function one() {", "  return 1;", "}", ""];
  const two = ["function two() {", "  return 2;", "}", ""];
  const three = ["function three() {", "  return 3;", "}"];
  const dir = project("slid", "src/steps.ts", `${[...one, ...three].join("\n")}\n`, { repo: true });
  const file = join(dir, "src/steps.ts");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "by hand"]);
  writeFileSync(file, `${[...one, ...two, ...three].join("\n")}\n`);
  // The patch says that the new block starts at the `}` of the first function. Git starts it later.
  const lines = [
    " function one() {",
    "   return 1;",
    "+}",
    "+",
    "+function two() {",
    "+  return 2;",
    " }",
    " ",
    " function three() {",
  ];
  const store = new Store(":memory:");
  try {
    // The commit is stamped with the time of this test run, so the edit is put an hour after it.
    record(store, "editor", {
      edits: [
        {
          ts: Date.now() + 3_600_000,
          path: file,
          kind: "update",
          tool: "Edit",
          hunks: [{ oldStart: 1, newStart: 1, lines }],
        },
      ],
    });
    const found = blameFile(store, file).lines;
    const fresh = found.map((l) => l.sha === null);
    assert.equal(fresh.filter(Boolean).length, 4);
    assert.notDeepEqual(fresh.slice(2, 6), [true, true, true, true], "git cut the block where the patch did");
    assert.deepEqual(
      found.map((l) => l.edit?.sessionId ?? null),
      fresh.map((isNew) => (isNew ? "editor" : null)),
    );
  } finally {
    store.close();
  }

  // A line typed by hand above a block is not the block's because the block ends with the same text.
  const dir2 = project("not-slid", "src/steps.ts", `${one.join("\n")}\n`, { repo: true });
  const file2 = join(dir2, "src/steps.ts");
  git(dir2, ["add", "-A"]);
  git(dir2, ["commit", "-q", "-m", "by hand"]);
  writeFileSync(file2, `${[...one, "// see below", "const step = 1;", "// see below"].join("\n")}\n`);
  const store2 = new Store(":memory:");
  try {
    record(store2, "editor", {
      edits: [
        {
          ts: Date.now() + 3_600_000,
          path: file2,
          kind: "update",
          tool: "Edit",
          hunks: [{ oldStart: 5, newStart: 5, lines: [" // see below", "+const step = 1;", "+// see below"] }],
        },
      ],
    });
    assert.deepEqual(authors(store2, file2), [null, null, null, null, null, "editor", "editor"]);
  } finally {
    store2.close();
  }
});

test("a block moves only where git dates its end before the edit and leaves the same lines open beside it", () => {
  const texts = ["before();", "}", "", "function added() {", "}", "", "after();"];
  const hour = 3_600_000;
  const run = (block: number[], fresh: number[], wrote: number | null = 10 * hour): Array<number | null> => {
    const credit: Array<Credit | null> = texts.map((_, i) =>
      block.includes(i) ? { edit: 7, evidence: "exact" } : null,
    );
    slideToGit(
      texts,
      credit,
      (line) => (fresh.includes(line) ? null : hour),
      () => wrote,
    );
    return credit.map((c) => c?.edit ?? null);
  };
  const at = (block: number[]): Array<number | null> => texts.map((_, i) => (block.includes(i) ? 7 : null));
  // The patch put the block one `}` and one blank line too low, or too high.
  assert.deepEqual(run([3, 4, 5], [1, 2, 3]), at([1, 2, 3]));
  assert.deepEqual(run([1, 2, 3], [3, 4, 5]), at([3, 4, 5]));
  assert.deepEqual(run([3, 4, 5], [2, 3, 4]), at([2, 3, 4]));
  // Git agrees with the patch, or dates nothing: the block stays.
  assert.deepEqual(run([3, 4, 5], [3, 4, 5]), at([3, 4, 5]));
  assert.deepEqual(run([3, 4, 5], [0, 1, 2, 3, 4, 5, 6]), at([3, 4, 5]));
  // The lines above are as old as the block's end, so they are not the block's either.
  assert.deepEqual(run([3, 4, 5], [3]), at([3, 4, 5]));
  // An edit that was made in another checkout has no time in this one's history.
  assert.deepEqual(run([3, 4, 5], [1, 2, 3], null), at([3, 4, 5]));
  // A line that is taken already is not open.
  const credit: Array<Credit | null> = texts.map((_, i) =>
    i >= 3 && i <= 5 ? { edit: 7, evidence: "exact" } : i === 2 ? { edit: 8, evidence: "exact" } : null,
  );
  slideToGit(
    texts,
    credit,
    (line) => (line >= 1 && line <= 3 ? null : hour),
    () => 10 * hour,
  );
  assert.deepEqual(
    credit.map((c) => c?.edit ?? null),
    [null, null, 8, 7, 7, 7, null],
  );
});

test("a command that ran after a line was committed did not write the line", () => {
  const line = "export const DEFAULT_MINUTES = 3;";
  const dir = project("committed-before", "src/timer.ts", `${line}\n`, { repo: true });
  const file = join(dir, "src/timer.ts");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "by hand"]);
  // The command wrote the file again with the same text, an hour after the commit. The file's time is after both.
  const later = new Date(Date.now() + 2 * 3_600_000);
  utimesSync(file, later, later);
  const store = new Store(":memory:");
  try {
    const command = `cat > src/timer.ts <<'EOF'\n${line}\nEOF`;
    record(store, "again", { cmds: [{ ts: Date.now() + 3_600_000, cwd: dir, command }] });
    assert.deepEqual(authors(store, file), [null]);
  } finally {
    store.close();
  }
  // The same command before the commit is what wrote it.
  const store2 = new Store(":memory:");
  try {
    const command = `cat > src/timer.ts <<'EOF'\n${line}\nEOF`;
    record(store2, "first", { cmds: [{ ts: Date.now() - 3_600_000, cwd: dir, command }] });
    assert.deepEqual(authors(store2, file), ["first"]);
  } finally {
    store2.close();
  }
});

test("a path that hangs on a variable is read like a relative name, not like a path from the root", () => {
  const line = "export const DEFAULT_MINUTES = 3;";
  const dir = project("hung", "src/timer.ts", `${line}\n`, { repo: true });
  const file = join(dir, "src/timer.ts");
  const forms = [
    `python3 - "$PWD" <<'PY'\nimport sys\nroot = sys.argv[1]\nopen(f"{root}/src/timer.ts", "w").write("${line}\\n")\nPY`,
    `python3 - "$PWD" <<'PY'\nimport sys\nroot = sys.argv[1]\nopen(root + "/src/timer.ts", "w").write("${line}\\n")\nPY`,
    `node - "$PWD" <<'JS'\nconst root = process.argv[2];\nrequire("fs").writeFileSync(\`\${root}/src/timer.ts\`, "${line}\\n");\nJS`,
  ];
  for (const command of forms) {
    const store = new Store(":memory:");
    try {
      // From another project's directory, nothing ties the variable to this checkout.
      record(store, "there", { cmds: [{ ts: minute(10), cwd: join(root, "there"), command }] });
      assert.deepEqual(authors(store, file), [null], command.slice(0, 60));
      record(store, "here", { cmds: [{ ts: minute(11), cwd: dir, command }] });
      assert.deepEqual(authors(store, file), ["here"], command.slice(0, 60));
    } finally {
      store.close();
    }
  }
  // A path written out from the root is still a full path, and this one is another file.
  const store = new Store(":memory:");
  try {
    const command = `python3 - <<'PY'\nopen("/src/timer.ts", "w").write("${line}\\n")\nPY`;
    record(store, "rooted", { cmds: [{ ts: minute(10), cwd: dir, command }] });
    assert.deepEqual(authors(store, file), [null]);
  } finally {
    store.close();
  }
});

test("a script that names another directory is credited only where its path is read whole", () => {
  const line = "export const DEFAULT_MINUTES = 3;";
  const dir = project("built", "src/timer.ts", `${line}\n`, { repo: true });
  const file = join(dir, "src/timer.ts");
  const py = (body: string): string => `python3 - "$PWD" <<'PY'\n${body}\nPY`;
  const js = (body: string): string => `node - "$PWD" <<'JS'\n${body}\nJS`;
  const by = (command: string, cwd = dir): string | null => {
    const store = new Store(":memory:");
    try {
      record(store, "s", { cmds: [{ ts: minute(10), cwd, command }] });
      return authors(store, file)[0]!;
    } finally {
      store.close();
    }
  };
  const write = `"w").write("${line}\\n")`;
  const here = `open(root + "/src/timer.ts", ${write}`;
  const put = `require("fs").writeFileSync(root + "/src/timer.ts", "${line}\\n");`;

  // REAL is where the script writes, and LOG is another directory that it names. These forms are read whole, so the
  // session is named when REAL is this checkout, whatever LOG is, and never when only LOG is.
  const read = [
    py(`log = "LOG"\nopen("REAL/src/timer.ts", ${write}`),
    py(`log = "LOG"\nroot = "REAL"\n${here}`),
    py(`log = "LOG"\nroot = "REAL"\nopen(f"{root}/src/timer.ts", ${write}`),
    py(`import os\nlog = "LOG"\nroot = "REAL"\nopen(os.path.join(root, "src/timer.ts"), ${write}`),
    py(`import os\nlog = "LOG"\nopen(os.path.join(\n  "REAL",\n  "src/timer.ts"), ${write}`),
    py(`from pathlib import Path\nlog = "LOG"\nroot = Path("REAL")\n(root / "src/timer.ts").write_text("${line}\\n")`),
    py(`from pathlib import Path\nlog = "LOG"\n(Path("REAL") / "src/timer.ts").write_text("${line}\\n")`),
    `python3 -c 'log = "LOG"; root = "REAL"; open(f"{root}/src/timer.ts", "w").write("${line}")'`,
    js(`const log = "LOG";\nconst root = "REAL";\n${put}`),
    js(`const log = "LOG";\nconst root = "REAL";\n${put.replace('root + "/src/timer.ts"', "`${root}/src/timer.ts`")}`),
    js(
      `const log = "LOG";\nconst root = "REAL";\n${put.replace('root + "/src/timer.ts"', 'require("path").join(root, "src/timer.ts")')}`,
    ),
  ];
  for (const form of read) {
    assert.equal(by(form.replace("REAL", dir).replace("LOG", "/work/a")), "s", form);
    assert.equal(by(form.replace("REAL", "/work/a").replace("LOG", dir)), null, form);
  }

  // A pattern with a backtick does not open a string.
  assert.equal(by(js(`const q = /\`/g;\nconst log = "/work/a";\nconst root = "${dir}";\n${put}`)), "s");

  // These are not read whole. With another directory in the text nobody is named, wherever that directory stands.
  const unread = [
    py(`import os\nrel = "src/timer.ts"\nopen(os.path.join("REAL", rel), ${write}`),
    py(`base = "REAL"\nroot = "LOG"\nopen(base + root + "/src/timer.ts", ${write}`),
    py(`root = "LOG"\nplace = make("REAL")\nput(place.write("x"), root, "src/timer.ts", "${line}\\n")`),
    py(`for f in ["src/timer.ts"]:\n  open("REAL/" + f, ${write}`),
    py(`root = "REAL"\nrun(\n    root="LOG",\n)\n${here}`),
    py(`root = "LOG"\nroot, x = "REAL", 1\n${here}`),
    py(`root = "LOG"\nif True: root = "REAL"\n${here}`),
    py(`root = "LOG"\nroot += "REAL"\n${here}`),
    py(`def main():\n  root = make("REAL")\n  t = """\nhello\n"""\n  ${here}\nmain()`),
    py(
      `def write(root, t):\n  with open(root + "/src/timer.ts", "w") as f:\n    f.write(t)\nwrite("REAL", "${line}\\n")`,
    ),
    py(`for root in ["LOG"] + ["REAL"]:\n  ${here}`),
    py(`for root in [\n  "REAL",  # don't move\n]:\n  ${here}`),
    py(`root = "REAL/"\nopen(root.rstrip("/") + "/src/timer.ts", ${write}`),
    py(`root = "LOG"\nwith place("REAL") as root:\n  ${here}`),
    py(`def a():\n  dirs = ["LOG"]\ndef b(dirs):\n  for root in dirs:\n    ${here}\nb(["REAL"])`),
    py(`root = "REAL"\nopen("%s/src/timer.ts" % root, ${write}`),
    py(`root = "LOG"\nopen("{root}/src/timer.ts".format(root="REAL"), ${write}`),
    py(`open("REAL/"\n  "src/timer.ts", ${write}`),
    py(`root = "REAL"\nopen("/".join([root, "src/timer.ts"]), ${write}`),
    py(`from pathlib import Path\nroot = Path("REAL")\n(root / "src" / "timer.ts").write_text("${line}\\n")`),
    py(`import os\nos.system("cd REAL && cp n src/timer.ts")\n# ${write}`),
    py(`import os\nroot = os.path.expanduser("~/a")\nbase = root\nopen(base + "/src/timer.ts", ${write}`),
    js(`const root = "REAL".split("/").join("/");\n${put}`),
    js(`const root = "LOG";\n["REAL"].forEach((root) => ${put.slice(0, -1)});`),
    js(`const root = "LOG";\n{\n  const root = "REAL";\n  ${put}\n}`),
    js(`let root = "LOG";\nfunction init() {\n  root = "REAL";\n}\ninit();\n${put}`),
    js(`const root = "REAL"\n  + "/x";\n${put}`),
    js(`const q = /\`/g;\nconst root = make("REAL");\n${put}`),
    js(`require("fs").writeFileSync(require("path").join("/backup", "LOG/src/timer.ts"), "${line}\\n"); // REAL`),
  ];
  for (const form of unread) assert.equal(by(form.replace("REAL", "/work/a").replace("LOG", dir)), null, form);

  // With no other directory in the text, the directory of the command decides.
  const open = [
    py(`for f in ["src/timer.ts"]:\n  open(f, ${write}`),
    py(`import sys\nroot = sys.argv[1]\nfor f in ["src/timer.ts"]:\n  open(root + "/" + f, ${write}`),
    py(`import sys\nopen("%s/src/timer.ts" % sys.argv[1], ${write}`),
    py(`import os\nopen(os.path.join("src", "timer.ts"), ${write}`),
    py(`for f in ["src/other.ts", "lib/b.ts", "src/timer.ts"]:\n  open(f, ${write}`),
  ];
  for (const form of open) {
    assert.equal(by(form), "s", form);
    assert.equal(by(form, "/work/a"), null, form);
  }
  // A value from the command line, a file that is only read, and a name that is opened as it stands decide alone.
  assert.equal(by(py(`import sys\nlog = "/work/a"\nroot = sys.argv[1]\n${here}`)), "s");
  assert.equal(by(py(`log = "/work/a"\nopen("src/timer.ts", ${write}`)), "s");
  assert.equal(by(py(`t = open("/work/a/new.txt").read()\nfor f in ["src/timer.ts"]:\n  open(f, ${write}`)), "s");
  // Another directory of this repository is another directory.
  assert.equal(by(py(`for root in ["${dir}/packages/a"]:\n  ${here}`)), null);
  assert.equal(by(py(`root = "${dir}" + "/packages/a"\n${here}`)), null);
  assert.equal(by(js(`const root = "${dir}"\n  + "/packages/a";\n${put}`)), null);
  assert.equal(by(py(`for d in ["${dir}/src"]:\n  open(d + "/timer.ts", ${write}`)), "s");
  // A piece in the middle leads to another directory, and may do so when it is not shown.
  assert.equal(by(py(`import os\nopen(os.path.join("${dir}", "lib", "src/timer.ts"), ${write}`)), null);
  assert.equal(by(py(`import sys\nopen(sys.argv[1] + "/lib" + "/src/timer.ts", ${write}`)), null);
  assert.equal(by(py(`for d in ["lib"]:\n  open(f"${dir}/{d}/src/timer.ts", ${write}`)), null);
  assert.equal(by(py(`root = "prod"\nopen(f"/other/{root}/src/timer.ts", ${write}`)), null);
  // Text that is only put together has no `/` of its own.
  assert.equal(by(py(`root = "${dir}"\nopen(root + "src/timer.ts", ${write}`)), null);
  assert.equal(by(py(`root = "${dir}"\nopen(f"{root}src/timer.ts", ${write}`)), null);
  assert.equal(by(py(`root = "${dir}/"\nopen(root + "src/timer.ts", ${write}`)), "s");
  // A path with a space in it is one path.
  const spaced = project("spaced", "my folder/timer.ts", `${line}\n`, { repo: true });
  for (const [path, who] of [
    [`${spaced}/my folder/timer.ts`, "s"],
    ["my folder/timer.ts", "s"],
    ["/work/a/my folder/timer.ts", null],
  ] as const) {
    const store = new Store(":memory:");
    try {
      record(store, "s", { cmds: [{ ts: minute(10), cwd: spaced, command: py(`open("${path}", ${write}`) }] });
      assert.deepEqual(authors(store, join(spaced, "my folder/timer.ts")), [who], path);
    } finally {
      store.close();
    }
  }
  // The path must end as this file's does.
  assert.equal(by(py(`import sys\nopen(sys.argv[1] + "/timer.ts", ${write}`)), null);
  assert.equal(by(py(`for f in ["lib/timer.ts", "."]:\n  open(f, ${write}`)), null);
  assert.equal(by(py(`open("lib/timer.ts", ${write}`)), null);
  assert.equal(by(py(`open("timer.ts", ${write}`)), null);
  assert.equal(by(py(`d = "lib"\nopen(f"{d}/timer.ts", ${write}`)), null);
  // Where the script went is not known, and neither is the variable.
  assert.equal(by(py(`import os, sys\nos.chdir(sys.argv[2])\nroot = sys.argv[1]\n${here}`)), null);
  // A shell script inside a command is read as the shell reads it.
  const before = process.env.HOME;
  process.env.HOME = root;
  try {
    const shell = (to: string): string => `bash -c 'echo "${line}" > "${to}/src/timer.ts"'`;
    assert.equal(by(shell("$HOME/built")), "s");
    assert.equal(by(shell("$HOME/other")), null);
    assert.equal(by(`bash -c 'log="/work/a"; echo "${line}" > src/timer.ts'`), "s");
    assert.equal(by(py(`import os\nroot = os.path.expanduser("~/built")\n${here}`)), "s");
  } finally {
    process.env.HOME = before;
  }
});
