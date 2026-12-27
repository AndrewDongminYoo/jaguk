import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeHunks, splitLines } from "./patch.ts";
import type { Hunk } from "./types.ts";

/**
 * An invented project with an invented history, for trying the commands and for the tests.
 * Three sessions work on a small tea timer. One works in a worktree, one edits through a shell script and hands a
 * test to a subagent, a formatter re-wraps a line, and two lines are changed by nobody on record.
 * Nothing here is read from the real transcripts.
 */
export interface Demo {
  root: string;
  repo: string;
  /** Environment that points jaguk at the invented transcripts and at an index of its own. */
  env: Record<string, string>;
  sessions: { pause: string; format: string; chime: string; other: string };
}

const SESSION = {
  pause: "a11ce000-0000-4000-8000-00000000a001",
  format: "b0b00000-0000-4000-8000-00000000b002",
  chime: "c4a12000-0000-4000-8000-00000000c003",
  other: "d0d00000-0000-4000-8000-00000000d004",
};

const MINUTE = 60_000;

const TIMER_0 = `export interface TimerOptions {
  minutes: number;
  onTick: (remaining: number) => void;
  onDone: () => void;
}

const DEFAULT_MINUTES = 3;

export function startTimer(options: Partial<TimerOptions> = {}) {
  const minutes = options.minutes ?? DEFAULT_MINUTES;
  let remaining = minutes * 60;
  const handle = setInterval(() => {
    remaining -= 1;
    options.onTick?.(remaining);
    if (remaining <= 0) {
      clearInterval(handle);
      options.onDone?.();
    }
  }, 1000);
  return () => clearInterval(handle);
}
`;

const TIMER_1 = TIMER_0.replace(
  "  let remaining = minutes * 60;\n  const handle = setInterval(() => {\n",
  "  let remaining = minutes * 60;\n  let paused = false;\n  const handle = setInterval(() => {\n    if (paused) return;\n",
).replace(
  "  return () => clearInterval(handle);\n",
  "  return {\n    stop: () => clearInterval(handle),\n    pause: () => {\n      paused = true;\n    },\n    resume: () => {\n      paused = false;\n    },\n  };\n",
);

const TIMER_2 = `import { chime } from "./chime.ts";\n\n${TIMER_1}`.replace(
  "      clearInterval(handle);\n      options.onDone?.();\n",
  "      clearInterval(handle);\n      chime();\n      options.onDone?.();\n",
);

const TIMER_3 = TIMER_2.replace(
  "  minutes: number;\n",
  "  minutes: number;\n  /** Overrides minutes when given. */\n  seconds?: number;\n",
).replace("  let remaining = minutes * 60;\n", "  let remaining = options.seconds ?? minutes * 60;\n");

const TIMER_4 = TIMER_3.replace("const DEFAULT_MINUTES = 3;", "const DEFAULT_MINUTES = 4;");

const PAUSE_1 = `import type { startTimer } from "./timer.ts";

type Timer = ReturnType<typeof startTimer>;

/** Wires a button to a running timer. The label says what a press will do next. */
export function bindPauseButton(button: HTMLButtonElement, timer: Timer): void {
  let paused = false;
  button.textContent = "Pause";
  button.addEventListener("click", () => {
    paused = !paused;
    if (paused) timer.pause();
    else timer.resume();
    button.textContent = paused ? "Resume" : "Pause";
  });
}
`;

const PAUSE_2 = PAUSE_1.replace(
  '    button.textContent = paused ? "Resume" : "Pause";\n',
  '    button.textContent = paused ? "Resume" : "Pause";\n    button.setAttribute("aria-pressed", String(paused));\n',
);

const CHIME = `/** Plays one soft tone. Browsers allow sound only after the page has been touched. */
export function chime(frequency = 880, seconds = 0.6): void {
  const context = new AudioContext();
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  oscillator.frequency.value = frequency;
  gain.gain.setValueAtTime(0.2, context.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, context.currentTime + seconds);
  oscillator.connect(gain).connect(context.destination);
  oscillator.start();
  oscillator.stop(context.currentTime + seconds);
}
`;

const FORMAT_0 = `export function formatRemaining(seconds: number): string {
  return \`\${seconds}s\`;
}
`;

const FORMAT_1 = `/** "4:05" while the tea steeps, "ready" at zero. */
export function formatRemaining(seconds: number): string {
  if (seconds <= 0) return "ready";
  return [Math.floor(seconds / 60).toString(), (seconds % 60).toString().padStart(2, "0")].join(":");
}
`;

// What a formatter makes of FORMAT_1: the long line is wrapped, and no line of it is left as it was written.
const FORMAT_2 = `/** "4:05" while the tea steeps, "ready" at zero. */
export function formatRemaining(seconds: number): string {
  if (seconds <= 0) return "ready";
  return [
    Math.floor(seconds / 60).toString(),
    (seconds % 60).toString().padStart(2, "0"),
  ].join(":");
}
`;

const TEST_1 = `import assert from "node:assert/strict";
import { test } from "node:test";
import { formatRemaining } from "./format.ts";

test("minutes and seconds", () => {
  assert.equal(formatRemaining(245), "4:05");
});
`;

const TEST_2 = `${TEST_1}
test("zero is ready", () => {
  assert.equal(formatRemaining(0), "ready");
});
`;

const README_0 = `# tea-timer

A timer for one cup of tea.
`;

const README_1 = `${README_0}
Green tea wants two minutes. Black tea wants four.
`;

const iso = (ts: number): string => new Date(ts).toISOString();

function patchRecord(hunks: Hunk[]): object[] {
  return hunks.map((h) => ({
    oldStart: h.oldStart,
    oldLines: h.lines.filter((l) => l[0] !== "+").length,
    newStart: h.newStart,
    newLines: h.lines.filter((l) => l[0] !== "-").length,
    lines: h.lines,
  }));
}

/** Writes a Claude Code transcript one record at a time, in the shape the real ones have. */
class ClaudeLog {
  private readonly lines: string[] = [];
  private n = 0;
  private readonly id: string;
  private readonly cwd: string;
  private readonly model: string;

  /** A subagent's transcript has no title: it belongs to the session that started it. */
  constructor(id: string, cwd: string, model: string, title: string | null) {
    this.id = id;
    this.cwd = cwd;
    this.model = model;
    if (title !== null) this.lines.push(JSON.stringify({ type: "custom-title", customTitle: title, sessionId: id }));
  }

  private base(ts: number): object {
    return {
      sessionId: this.id,
      timestamp: iso(ts),
      cwd: this.cwd,
      gitBranch: "main",
      version: "2.1.358",
      isSidechain: false,
    };
  }

  prompt(ts: number, text: string): void {
    this.lines.push(
      JSON.stringify({
        ...this.base(ts),
        type: "user",
        origin: { kind: "human" },
        message: { role: "user", content: text },
      }),
    );
  }

  say(ts: number, text: string): void {
    this.lines.push(
      JSON.stringify({
        message: { model: this.model, role: "assistant", content: [{ type: "text", text }] },
        type: "assistant",
        ...this.base(ts),
      }),
    );
  }

  bash(ts: number, command: string): void {
    this.lines.push(
      JSON.stringify({
        ...this.base(ts),
        type: "assistant",
        message: {
          model: this.model,
          role: "assistant",
          content: [{ type: "tool_use", id: `toolu_${++this.n}`, name: "Bash", input: { command } }],
        },
      }),
    );
  }

  private result(ts: number, toolUseResult: object): void {
    this.lines.push(
      JSON.stringify({
        ...this.base(ts),
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${++this.n}`, content: "ok" }] },
        toolUseResult,
      }),
    );
  }

  edit(ts: number, path: string, before: string, after: string): void {
    this.result(ts, {
      filePath: path,
      oldString: "",
      newString: "",
      originalFile: null,
      structuredPatch: patchRecord(makeHunks(splitLines(before), splitLines(after))),
      userModified: false,
      replaceAll: false,
    });
  }

  write(ts: number, path: string, content: string): void {
    this.result(ts, {
      type: "create",
      filePath: path,
      content,
      structuredPatch: [],
      originalFile: null,
      userModified: false,
    });
  }

  /**
   * An Edit as a subagent's transcript records it: the call, then a result that only says that it worked.
   * There is no patch and no line number.
   */
  plainEdit(ts: number, path: string, oldString: string, newString: string): void {
    const id = `toolu_${++this.n}`;
    this.lines.push(
      JSON.stringify({
        message: {
          model: this.model,
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id,
              name: "Edit",
              input: { file_path: path, old_string: oldString, new_string: newString },
            },
          ],
        },
        type: "assistant",
        ...this.base(ts - 1000),
      }),
      JSON.stringify({
        ...this.base(ts),
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: id, content: `The file ${path} has been updated successfully.` },
          ],
        },
      }),
    );
  }

  save(file: string): void {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${this.lines.join("\n")}\n`);
  }
}

/** Writes a Codex rollout in the shape the real ones have. */
class CodexLog {
  private readonly lines: string[] = [];
  private n = 0;
  private readonly id: string;
  private readonly cwd: string;

  constructor(id: string, cwd: string, model: string, ts: number) {
    this.id = id;
    this.cwd = cwd;
    this.lines.push(
      JSON.stringify({ timestamp: iso(ts), ordinal: 0, type: "session_meta", payload: { id, session_id: id, cwd } }),
    );
    this.lines.push(JSON.stringify({ timestamp: iso(ts), ordinal: 1, type: "turn_context", payload: { cwd, model } }));
  }

  private item(ts: number, item: object): void {
    this.lines.push(
      JSON.stringify({
        timestamp: iso(ts),
        ordinal: this.lines.length,
        type: "event_msg",
        payload: { type: "item_completed", thread_id: this.id, item },
      }),
    );
  }

  prompt(ts: number, text: string): void {
    this.item(ts, { type: "UserMessage", id: `item-${++this.n}`, content: [{ type: "text", text }] });
  }

  command(ts: number, command: string): void {
    this.item(ts, {
      type: "CommandExecution",
      id: `exec-${++this.n}`,
      command: ["/bin/zsh", "-lc", command],
      cwd: `file://${this.cwd}`,
      status: "completed",
      exit_code: 0,
    });
  }

  change(ts: number, path: string, before: string | null, after: string): void {
    const hunks = makeHunks(before === null ? [] : splitLines(before), splitLines(after));
    const diff = patchRecord(hunks)
      .map((h) => {
        const r = h as { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] };
        return `@@ -${before === null ? 0 : r.oldStart},${r.oldLines} +${r.newStart},${r.newLines} @@\n${r.lines.join("\n")}\n`;
      })
      .join("");
    this.item(ts, {
      type: "FileChange",
      id: `exec-${++this.n}`,
      changes: { [path]: { type: before === null ? "add" : "update", unified_diff: diff, move_path: null } },
      status: "completed",
    });
  }

  save(file: string): void {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${this.lines.join("\n")}\n`);
  }
}

function git(repo: string, ts: number, args: string[]): void {
  const date = iso(ts);
  const r = spawnSync(
    "git",
    [
      "-C",
      repo,
      "-c",
      "user.name=Mina Park",
      "-c",
      "user.email=mina@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "init.defaultBranch=main",
      ...args,
    ],
    { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } },
  );
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
}

/** A directory that holds this file was made by `buildDemo`, and may be replaced by it. */
const MARKER = ".jaguk-demo";

/**
 * Builds the invented project in `root`. `now` is when the newest event happened.
 * `root` must be missing, empty, or an earlier demo. Any other directory is left alone and an error is thrown.
 */
export function buildDemo(root: string, now = Date.now()): Demo {
  if (existsSync(root)) {
    // `lstat` does not follow a link, so a link to a directory is refused.
    const st = lstatSync(root);
    if (!st.isDirectory()) throw new Error(`${root} is not a directory`);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new Error(`${root} belongs to another user`);
    }
    const names = readdirSync(root);
    if (names.length > 0 && !names.includes(MARKER)) {
      throw new Error(`${root} is not empty and was not made by \`jaguk demo\`. It is left as it is.`);
    }
    // The directory itself stays, so that nothing can be put in its place between the check and the build.
    for (const name of names) rmSync(join(root, name), { recursive: true, force: true });
  } else {
    mkdirSync(dirname(root), { recursive: true });
    mkdirSync(root, { mode: 0o700 });
  }
  writeFileSync(join(root, MARKER), "", { flag: "wx" });
  const repo = join(root, "tea-timer");
  const worktree = join(root, "tea-timer-worktrees", "chime");
  const claude = join(root, "claude");
  const codex = join(root, "codex");
  mkdirSync(join(repo, "src"), { recursive: true });

  // Minutes after the first prompt. The story ends about forty minutes before `now`.
  const start = now - 240 * MINUTE;
  const at = (minutes: number, seconds = 0): number => start + minutes * MINUTE + seconds * 1000;
  const file = (rel: string): string => join(repo, rel);
  const put = (rel: string, content: string, ts: number): void => {
    writeFileSync(file(rel), content);
    utimesSync(file(rel), new Date(ts), new Date(ts));
  };

  // A person starts the project by hand, a month earlier.
  const origin = start - 30 * 24 * 60 * MINUTE;
  git(repo, origin, ["init", "-q", "-b", "main"]);
  put("README.md", README_0, origin);
  put("src/timer.ts", TIMER_0, origin);
  put("src/format.ts", FORMAT_0, origin);
  git(repo, origin, ["add", "-A"]);
  git(repo, origin, ["commit", "-q", "-m", "feat: count down one cup of tea"]);

  // Session one, Claude Code: a pause button.
  const pause = new ClaudeLog(SESSION.pause, repo, "claude-opus-5-6", "Pause button");
  pause.prompt(at(0), "Add a pause button. Pausing must not lose the remaining time.");
  pause.bash(at(0, 20), "rg -n setInterval src/");
  pause.edit(at(2), file("src/timer.ts"), TIMER_0, TIMER_1);
  pause.write(at(4), file("src/pause.ts"), PAUSE_1);
  put("src/timer.ts", TIMER_1, at(2));
  put("src/pause.ts", PAUSE_1, at(4));
  git(repo, at(12), ["add", "-A"]);
  git(repo, at(12), ["commit", "-q", "-m", "feat: pause and resume the timer"]);

  // Session two, Codex: mm:ss. Its work stays uncommitted.
  const format = new CodexLog(SESSION.format, repo, "gpt-6.3-astra", at(40));
  format.prompt(at(40), 'Show the remaining time as mm:ss, and say "ready" at zero.');
  format.command(at(40, 30), "cat src/format.ts");
  format.change(at(41), file("src/format.ts"), FORMAT_0, FORMAT_1);
  format.change(at(42), file("src/format.test.ts"), null, TEST_1);
  put("src/format.ts", FORMAT_1, at(41));
  put("src/format.test.ts", TEST_1, at(42));

  // Session three, Claude Code in a worktree: a chime. The worktree is merged and removed, so its path is gone.
  const chime = new ClaudeLog(SESSION.chime, worktree, "claude-fable-5-2", "Chime when ready");
  chime.prompt(at(70), "Play a chime when the tea is ready. Work in a worktree so the pause work is not disturbed.");
  chime.bash(at(71), "git worktree add ../tea-timer-worktrees/chime -b feat/chime");
  chime.write(at(73), join(worktree, "src/chime.ts"), CHIME);
  chime.edit(at(75), join(worktree, "src/timer.ts"), TIMER_1, TIMER_2);
  put("src/chime.ts", CHIME, at(95));
  put("src/timer.ts", TIMER_2, at(95));
  git(repo, at(95), ["add", "src/chime.ts", "src/timer.ts"]);
  git(repo, at(95), ["commit", "-q", "-m", "feat: chime when the tea is ready"]);

  // Session one again. It edits through a shell script, runs a formatter, and changes one constant with sed.
  // The person only says yes. What the work is about stands in the question before it.
  pause.say(
    at(119),
    "The pause button works.\n\nShall I let the caller pass seconds too, and mark the button as pressed while paused?",
  );
  pause.prompt(at(120), "Yes, do that.");
  pause.bash(
    at(121),
    [
      "python3 - <<'PY'",
      "from pathlib import Path",
      `p = Path(${JSON.stringify(file("src/timer.ts"))})`,
      "s = p.read_text()",
      's = s.replace("  minutes: number;\\n", "  minutes: number;\\n  /** Overrides minutes when given. */\\n  seconds?: number;\\n")',
      's = s.replace("  let remaining = minutes * 60;", "  let remaining = options.seconds ?? minutes * 60;")',
      "p.write_text(s)",
      "PY",
    ].join("\n"),
  );
  pause.edit(at(123), file("src/pause.ts"), PAUSE_1, PAUSE_2);
  // It hands the test to a subagent. A subagent's transcript holds the call and a plain result, with no patch.
  const tester = new ClaudeLog(SESSION.pause, repo, "claude-haiku-5-5", null);
  tester.prompt(at(124), "Add a test to src/format.test.ts for zero seconds. Change nothing else.");
  const last = '  assert.equal(formatRemaining(245), "4:05");\n});\n';
  tester.plainEdit(at(125), file("src/format.test.ts"), last, last + TEST_2.slice(TEST_1.length));
  const agents = join(claude, "projects", "-demo-tea-timer", SESSION.pause, "subagents");
  tester.save(join(agents, "agent-a7e57.jsonl"));
  writeFileSync(join(agents, "agent-a7e57.meta.json"), JSON.stringify({ agentType: "test-writer" }));
  pause.bash(at(131), "npx prettier --write src/");
  pause.bash(at(150), "sed -i '' 's/DEFAULT_MINUTES = 3/DEFAULT_MINUTES = 4/' src/timer.ts && npm test");
  put("src/pause.ts", PAUSE_2, at(123));
  put("src/format.test.ts", TEST_2, at(125));
  put("src/format.ts", FORMAT_2, at(131, 3));
  put("src/timer.ts", TIMER_4, at(150, 2));

  // And one line that nobody on record wrote.
  put("README.md", README_1, at(200));

  // A session in another project wrote a file of the same name with the same line. It has nothing to do with this one.
  const other = new ClaudeLog(SESSION.other, join(root, "other-app"), "claude-opus-5-6", "Steep time");
  other.prompt(at(139), "Set the default steep time to four minutes.");
  other.bash(
    at(140),
    "cat > src/timer.ts <<'EOF'\nconst DEFAULT_MINUTES = 4;\nexport const SECONDS = DEFAULT_MINUTES * 60;\nEOF",
  );
  other.save(join(claude, "projects", "-demo-other-app", `${SESSION.other}.jsonl`));

  pause.save(join(claude, "projects", "-demo-tea-timer", `${SESSION.pause}.jsonl`));
  chime.save(join(claude, "projects", "-demo-tea-timer-worktrees-chime", `${SESSION.chime}.jsonl`));
  const day = new Date(at(40));
  const folder = [
    String(day.getFullYear()),
    String(day.getMonth() + 1).padStart(2, "0"),
    String(day.getDate()).padStart(2, "0"),
  ];
  format.save(
    join(
      codex,
      "sessions",
      ...folder,
      `rollout-${iso(at(40)).slice(0, 19).replace(/:/g, "-")}-${SESSION.format}.jsonl`,
    ),
  );

  // The pause session counts as running for as long as the process that built the demo has a parent.
  mkdirSync(join(claude, "sessions"), { recursive: true });
  writeFileSync(
    join(claude, "sessions", `${process.ppid}.json`),
    JSON.stringify({
      pid: process.ppid,
      sessionId: SESSION.pause,
      cwd: repo,
      name: "Pause button",
      status: "busy",
      startedAt: at(0),
      updatedAt: now,
    }),
  );

  return {
    root,
    repo,
    env: { JAGUK_CLAUDE_DIR: claude, JAGUK_CODEX_DIR: codex, JAGUK_CACHE_DIR: join(root, "cache") },
    sessions: SESSION,
  };
}
