# Commands

The examples show the invented project that `jaguk demo` builds.

| Command                | Answers                                                           |
| ---------------------- | ----------------------------------------------------------------- |
| `jaguk [status] [dir]` | Who wrote the changes that are not committed yet?                 |
| `jaguk blame <file>`   | Who wrote each line: session, prompt, commit?                     |
| `jaguk who <file>`     | Which edits has this file had, and how much of each is left?      |
| `jaguk log [rev]`      | Which sessions did each commit come from?                         |
| `jaguk why [rev]`      | The same for one commit, file by file, with the prompts.          |
| `jaguk live`           | Which sessions are running now, and where do they collide?        |
| `jaguk map [dir]`      | One page: the repository cut open, with a layer for each session. |
| `jaguk session <id>`   | What was one session asked, and what did it change?               |
| `jaguk index`          | Update the index and print what it holds.                         |
| `jaguk demo [dir]`     | Build an invented project to try the commands on.                 |

`jaguk <file>` is `jaguk blame <file>`, and `jaguk <dir>` is `jaguk status <dir>`.

| Option           | Meaning                                                              |
| ---------------- | -------------------------------------------------------------------- |
| `-L <from>,<to>` | `blame`: only these lines. `-L 10,+5` is five lines from line 10.    |
| `-n <count>`     | `log`: number of commits. The default is 12.                         |
| `--hours <n>`    | `live`: how far back to look for edits. The default is 6.            |
| `--watch`        | `live`: draw again every two seconds.                                |
| `--out <file>`   | `map`: where to write the page. The default is next to the index.    |
| `--open`         | `map`: open the page in the browser.                                 |
| `--rebuild`      | `index`: delete the index and read every transcript again.           |
| `--json`         | Machine-readable output. Every command except `demo` has it.         |
| `--no-index`     | Answer from the index as it is, without reading new transcript text. |
| `--no-color`     | Plain text. `NO_COLOR` and a pipe have the same effect.              |

## blame

```log
  src/timer.ts  36 lines · tea-timer (main)

  A █████████                  14 lines  39%  claude opus-5-6 · a11ce000 · Dec 25 21:00 → 22:59
      3 written through a script or shell command
   11 ↳ “Add a pause button. Pausing must not lose the remaining time.”
    3 ↳ “Yes, do that.” ← “Shall I let the caller pass seconds too, and mark the button as pressed while…”
  B ██                          3 lines   8%  claude fable-5-2 · c4a12000 · Dec 25 22:13
      3 written in another checkout
      ↳ “Play a chime when the tea is ready. Work in a worktree so the pause work is not disturbed.”
  ? █                            1 line   3%  an unknown hand: not committed, and nothing on record wrote it
  · ████████████               18 lines  50%  git history only: committed, with no session on record

   1 B↗ 6508435 │ import { chime } from "./chime.ts";
   2 B↗ 6508435 │
   3 ·  f23b44d │ export interface TimerOptions {
   4 ·  f23b44d │   minutes: number;
   5 A$         ┃   /** Overrides minutes when given. */
   6 A$         ┃   seconds?: number;
   7 ·  f23b44d │   onTick: (remaining: number) => void;
   8 ·  f23b44d │   onDone: () => void;
   9 ·  f23b44d │ }
  10 ·  f23b44d │
  11 ?          ┃ const DEFAULT_MINUTES = 4;
  12 ·  f23b44d │
  13 ·  f23b44d │ export function startTimer(options: Partial<TimerOptions> = {}) {
  14 ·  f23b44d │   const minutes = options.minutes ?? DEFAULT_MINUTES;
  15 A$         ┃   let remaining = options.seconds ?? minutes * 60;
  16 A  002b146 │   let paused = false;
  17 ·  f23b44d │   const handle = setInterval(() => {
  18 A  002b146 │     if (paused) return;
```

A letter is a session, `·` is git history with no session on record, and `?` is a line that nothing on record wrote.
The mark after the letter says how the line was linked, as [How jaguk works](how-it-works.md) explains.
A prompt that only answers the agent, such as "yes", is followed by the question that it answers (`←`).
`│` stands before a committed line, and `┃` before one that is not committed.

## status

```log
  tea-timer (main)  5 changed files · +24 −3 · 24 uncommitted lines

  A █████████████              13 lines  54%  codex gpt-6.3-astra · b0b00000 · Dec 25 21:39  ● live
      4 reformatted since
      ↳ “Show the remaining time as mm:ss, and say "ready" at zero.”
  B ████████                    8 lines  33%  claude opus-5-6 · a11ce000 · Dec 25 22:59 → 23:03  ● live
      4 by subagent test-writer, 3 written through a script or shell command
      ↳ “Yes, do that.” ← “Shall I let the caller pass seconds too, and mark the button as pressed while…”
  ? ███                         3 lines  13%  an unknown hand: nothing on record wrote these lines

   M README.md              +2         ████████████  ? 2
   M src/format.ts          +6     −1  ████████████  A 6
   M src/pause.ts           +1         ████████████  B 1
   M src/timer.ts           +4     −2  ████████████  B 3 · ? 1
  ?? src/format.test.ts    +11         ████████████  A 7 · B 4

  ? unknown hand  uncommitted lines that no Edit, Write or script on record wrote
    README.md:4-5
      last written Dec 26 00:18:38, and no Edit or Write ran then
      no session ran a command near that time: a person, an editor or a hook
    src/timer.ts:11
      last written Dec 25 23:28:40, and no Edit or Write ran then
      23:28:38  B  sed -i '' 's/DEFAULT_MINUTES = 3/DEFAULT_MINUTES = 4/' src/timer.… ← in-place edit
```

A line that nothing on record wrote is the interesting one.
`jaguk` reads the time of the file's last write and lists the commands that sessions were running then.
A command that names the file is listed alone.
When no session ran anything near that time, the line came from a person, an editor or a hook.

## log and why

```log
  tea-timer (main)  3 commits · whose lines each one added

  6508435 Dec 25 22:33  ████████████    +15  B 100%           feat: chime when the tea is ready
  002b146 Dec 25 21:10  ████████████    +26  A 100%           feat: pause and resume the timer
  f23b44d Nov 25 20:58  ████████████    +27  no session       feat: count down one cup of tea

  A █████████                  26 lines  38%  claude opus-5-6 · a11ce000 · Dec 25 21:00 → 21:02  ● live
      ↳ “Add a pause button. Pausing must not lose the remaining time.”
  B █████                      15 lines  22%  claude fable-5-2 · c4a12000 · Dec 25 22:11 → 22:13
      15 written in another checkout
      ↳ “Play a chime when the tea is ready. Work in a worktree so the pause work is not disturbed.”
  · ██████████                 27 lines  40%  no session on record: typed by hand, written by a tool, or older than the index
```

`jaguk why <rev>` shows one commit with a row for each file.
Lock files and generated files are counted, and their lines are not examined.

## who

```log
  src/timer.ts  3 recorded edits by 2 sessions · tea-timer (main)

  Dec 25 21:00  A  Edit          +11    −1  11 alive    “Add a pause button. Pausing must not lose the rem…”
  Dec 25 22:13  B↗ Edit           +3    −0  3 alive     “Play a chime when the tea is ready. Work in a wor…”
  Dec 25 22:59  A$ Bash                     3 alive     “Yes, do that.” ← “Shall I let the caller pass sec…”
```

"Alive" is the number of lines that an edit wrote and that are still in the file.

## live

```log
  jaguk live  2 sessions running · 00:58:39  ⚠ 2 collisions

  ● A  tea-timer (main)                             codex gpt-6.3-astra · b0b00000 · busy · 1s ago
       “Show the remaining time as mm:ss, and say "ready" at zero.”
       2 files +10 −1 in 6h: src/format.test.ts, src/format.ts
  ● B  tea-timer (main)                             claude opus-5-6 · a11ce000 · busy · 1s ago
       Pause button
       “Yes, do that.” ← “Shall I let the caller pass seconds too, and mark the button as pressed while p…”
       3 files +31 −1 in 6h: src/format.test.ts, src/pause.ts, src/timer.ts

  ⚠ A and B share one working tree: tea-timer (main)
  ⚠ tea-timer/src/format.test.ts
      B 23:03  ·  A 21:40  not committed
```

Two things count as a collision.
Two running sessions share one working tree, so each sees the other's half-finished files.
Or two sessions edited the same file inside the window, one of them is still running, and the file is not committed.

Claude Code registers each running process under `sessions/` in its config directory.
Codex keeps no such list, so a Codex session counts as running when its rollout was written in the last three minutes.

## map

![The invented project cut open: three layers of earth over pale stone, with the prompts that left the most lines in the margin](map.jpg)

`jaguk map` writes one page for the whole repository, and the page opens with the repository cut open.

- From left to right is the repository: every file, end to end, in the order of its path.
- One layer is one session. A session that worked earlier lies lower, and its layer is thicker under the files where it wrote more.
- The pale stone at the bottom is every line with no session on record.
- A red mark is a trace: the place where one prompt left the most lines standing. Its sentence is in the margin.
- An arrow in the margin stands before the words of the agent. The prompt was only a short answer to them, such as "yes". Point at the sentence to read both.

The area of a layer follows the lines of its session that are still in the files.
A layer needs one hundredth of what is drawn, about six pixels of mean thickness. A session with fewer lines is a seam, a dashed red line where the session lies in the order.
Stone that is more than half of the lines is cut to three tenths of the drawing, with a break across the wall and the number of lines below it. A repository that is older than its record would otherwise show nothing else.
The large folds come from where a session wrote. The fine tremor of the lines and the grain of the soil are drawn for the eye.

Under the section, the page lists the layers from the surface down, and then draws every file as a bar, line by line, in the colours of the layers.
Select a layer to see only its lines, and point at a bar to read the prompt behind a line.

The page is one file that loads nothing: its content security policy forbids every request.
It holds prompts, so it is written next to the index with the same permissions.

## session

```log
  claude opus-5-6 · a11ce000-0000-4000-8000-00000000a001
  ~/code/tea-timer (main)
  Dec 25 20:58 → Dec 25 23:28 · 4 edits in 3 files · +31 −1

  Dec 25 20:58  “Add a pause button. Pausing must not lose the remaining time.”
                new src/pause.ts                                           +15    −0
                mod src/timer.ts                                           +11    −1
  Dec 25 22:58  “Yes, do that.” ← “Shall I let the caller pass seconds too, and mark the button as pressed…”
                mod src/pause.ts                                            +1    −0
                3 shell commands that can write files: 1 script, 1 formatter, 1 in-place edit
  Dec 25 23:02  subagent test-writer  “Add a test to src/format.test.ts for zero seconds. Change nothing e…”
                mod src/format.test.ts                                      +4    −0
```

The start of a session id is enough, as long as it matches one session.
The last line of a turn counts the shell commands that can write files, because a session that edits through the shell has few edits to list.
