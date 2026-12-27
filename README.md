# jaguk

`git blame` stops at the commit.
`jaguk` goes on to the agent session and the prompt.

`jaguk` (자국) is the Korean word for the mark that a hand leaves.
The tool reads the transcripts that Claude Code and Codex keep on your machine, and it answers one question about any line of any file: which session wrote this, and what had it been asked to do?

```log
  src/timer.ts  36 lines · tea-timer (main)

  A █████████                  14 lines  39%  claude opus-5-6 · a11ce000 · Dec 25 21:00 → 22:59
      3 written through a script or shell command
   11 ↳ “Add a pause button. Pausing must not lose the remaining time.”
    3 ↳ “Let the caller pass seconds too, and mark the button as pressed while paused.”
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

The picture shows an invented project, built by `jaguk demo`.

## Why

Several agent sessions work in one repository, in worktrees, at the same time.
A file changes, and the harness says only that it was "modified by the user or by a linter".
`git blame` names a commit, and a commit made by a formatter names nobody.

The answer is already on the disk.
Every Edit, every Write, every applied patch and every shell command is in a transcript, next to the prompt that led to it.
`jaguk` indexes those transcripts and joins them to the lines of your files.

## Run it

Node.js 24 or later runs the TypeScript sources directly.
There is nothing to build and there are no runtime dependencies.

```bash
git clone https://github.com/AndrewDongminYoo/jaguk.git
ln -s "$PWD/jaguk/bin/jaguk" ~/.local/bin/jaguk

cd any/repository
jaguk
```

The first run reads every transcript, which takes a few seconds for each gigabyte.
Every later run reads only what the transcripts gained.

To try the commands without reading a real transcript, build the invented project.
It prints the environment variables that point `jaguk` at invented transcripts and at an index of its own.

```bash
jaguk demo
```

## Commands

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

### status

```log
  tea-timer (main)  5 changed files · +24 −3 · 24 uncommitted lines

  A █████████████              13 lines  54%  codex gpt-6.3-astra · b0b00000 · Dec 25 21:39  ● live
      4 reformatted since
      ↳ “Show the remaining time as mm:ss, and say "ready" at zero.”
  B ████████                    8 lines  33%  claude opus-5-6 · a11ce000 · Dec 25 22:59 → 23:03  ● live
      4 by subagent test-writer, 3 written through a script or shell command
      ↳ “Let the caller pass seconds too, and mark the button as pressed while paused.”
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

### log and why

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

### who

```log
  src/timer.ts  3 recorded edits by 2 sessions · tea-timer (main)

  Dec 25 21:00  A  Edit          +11    −1  11 alive    “Add a pause button. Pausing must not lose the rem…”
  Dec 25 22:13  B↗ Edit           +3    −0  3 alive     “Play a chime when the tea is ready. Work in a wor…”
  Dec 25 22:59  A$ Bash                     3 alive     “Let the caller pass seconds too, and mark the but…”
```

"Alive" is the number of lines that an edit wrote and that are still in the file.

### live

```log
  jaguk live  2 sessions running · 00:58:39  ⚠ 2 collisions

  ● A  tea-timer (main)                             codex gpt-6.3-astra · b0b00000 · busy · 1s ago
       “Show the remaining time as mm:ss, and say "ready" at zero.”
       2 files +10 −1 in 6h: src/format.test.ts, src/format.ts
  ● B  tea-timer (main)                             claude opus-5-6 · a11ce000 · busy · 1s ago
       Pause button
       “Let the caller pass seconds too, and mark the button as pressed while paused.”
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

### map

![The invented project cut open: three layers of earth over pale stone, with the prompts that left the most lines in the margin](docs/map.jpg)

`jaguk map` writes one page for the whole repository, and the page opens with the repository cut open.

- From left to right is the repository: every file, end to end, in the order of its path.
- One layer is one session. A session that worked earlier lies lower, and its layer is thicker under the files where it wrote more.
- The pale stone at the bottom is every line with no session on record.
- A red mark is a trace: the place where one prompt left the most lines standing. Its sentence is in the margin.

The area of a layer follows the lines of its session that are still in the files.
A layer needs one hundredth of what is drawn, about six pixels of mean thickness. A session with fewer lines is a seam, a dashed red line where the session lies in the order.
Stone that is more than half of the lines is cut to three tenths of the drawing, with a break across the wall and the number of lines below it. A repository that is older than its record would otherwise show nothing else.
The large folds come from where a session wrote. The fine tremor of the lines and the grain of the soil are drawn for the eye.

Under the section, the page lists the layers from the surface down, and then draws every file as a bar, line by line, in the colours of the layers.
Select a layer to see only its lines, and point at a bar to read the prompt behind a line.

The page is one file that loads nothing: its content security policy forbids every request.
It holds prompts, so it is written next to the index with the same permissions.

### session

```log
  claude opus-5-6 · a11ce000-0000-4000-8000-00000000a001
  ~/code/tea-timer (main)
  Dec 25 20:58 → Dec 25 23:28 · 4 edits in 3 files · +31 −1

  Dec 25 20:58  “Add a pause button. Pausing must not lose the remaining time.”
                new src/pause.ts                                           +15    −0
                mod src/timer.ts                                           +11    −1
  Dec 25 22:58  “Let the caller pass seconds too, and mark the button as pressed while paused.”
                mod src/pause.ts                                            +1    −0
                3 shell commands that can write files: 1 script, 1 formatter, 1 in-place edit
  Dec 25 23:02  subagent test-writer  “Add a test to src/format.test.ts for zero seconds. Change nothing e…”
                mod src/format.test.ts                                      +4    −0
```

The start of a session id is enough, as long as it matches one session.
The last line of a turn counts the shell commands that can write files, because a session that edits through the shell has few edits to list.

## How a line gets its author

`jaguk` walks a file backwards through its recorded edits, newest first, the way `git blame` walks commits.
It keeps a model of the file and undoes one edit at a time.
The lines that the edit added leave the model, and they take the edit as their author.
The lines that the edit removed come back, so that the edit before it finds the file as it left it.
A line that is still in the model at the end was written by something that no transcript recorded.

The link between a line and a session has one of five strengths.

| Mark | Evidence    | Meaning                                                                                                  |
| ---- | ----------- | -------------------------------------------------------------------------------------------------------- |
|      | `exact`     | An Edit, a Write or an applied patch wrote this text at this line.                                       |
|      | `shifted`   | The same, and other changes have moved the line since.                                                   |
| `≈`  | `restyled`  | The edit wrote this line, and only its form changed since: spacing, quotes, a trailing comma, a re-wrap. |
| `↗`  | `elsewhere` | The edit wrote this text into another checkout of the same file, such as a worktree.                     |
| `$`  | `scripted`  | No edit wrote the line, but its text is in a shell command or a script that the session ran.             |

A wrong author is worse than no author.
Where the evidence is thin, the line stays unknown.

`restyled` is why a commit named "format the sources" does not hide who wrote the code.
When a formatter splits one long line into five, no line is left as it was written.
`jaguk` compares the words between the two neighbours that still match, with the formatter's choices taken out: spacing, quote style, commas, parentheses.
The words themselves must be the same, so `wait(1, 0)` is not `wait(10)`.
A short line such as `}` keeps its author only between two lines that also match.

`elsewhere` follows work through a worktree.
An edit made at `repo-worktrees/feature/src/a.ts` is the same file as `repo/src/a.ts` when both checkouts share one `.git` directory.
A worktree that has been removed cannot be asked, but the command that made it can.
A removed directory is accepted when a session on record made it with `git worktree add` from this repository, or when it was where worktrees are put on purpose: under a `worktrees` directory inside the repository, or in a directory named `<repository>-worktrees`.
A directory that only starts with the repository's name, as `api-docs` does for `api`, is another project.
An edit of the path itself always comes first, and an edit elsewhere explains only what is left.

A subagent's transcript records an edit as a call and a plain "updated successfully", with no patch and no line numbers.
`jaguk` rebuilds such an edit from what the call asked for, and finds its lines in the file by their text.
The line then names the session that started the subagent, and the prompt is what the person had asked that session, not the brief that the session wrote for the subagent.

`scripted` covers a session that edits through the shell: a here-document, `python3 -c`, or a patch script that it wrote to a scratch directory and then ran.
The claim is weaker than an edit record, so five conditions apply.
The command or the script must name the file.
It must be able to write into the file: a redirect whose target is the file, an in-place edit, a script that writes, or a scratch file that the session went on to run or copy. A command that reads or searches the file is credited with nothing, however much of it the command quotes.
It must concern this checkout: it names the file's path or the checkout's directory, or it ran inside a checkout of the repository.
It must have run when the line could have been written: after the file's last commit for an uncommitted line, before the commit for a committed one.
And it must contain the line's text, in the part of the command line that writes: in `sed -i … a.ts && grep 'x' a.ts`, the text that `grep` looked for does not count.
A script that looks for a line and puts it back, as in `s.replace("a\n", "a\nb\n")`, holds the line once more than the file does. That line was in the file before, so only `b` is credited.

An edit's own patch and git do not always cut a new block out of a file at the same place.
A function put after another function ends with the same `}` and blank line as the lines right above it, so the block may start one such line earlier or later.
Where git dates the end of an edit's block before the edit, and leaves as many lines of the same text open beside it, `jaguk` moves the block to where git shows it.

The JSON output carries the evidence for every line, so a caller can decide how much to trust.

## For agents

Every command prints JSON with `--json`.
An agent that finds a file changed under it can ask before it guesses.

```bash
jaguk status --json | jq '.files[] | {path, sessions, unknown, suspects}'
jaguk blame src/timer.ts -L 11,11 --json | jq '.lines[0] | {session, evidence, commit}'
jaguk live --json | jq '{sharedWorkingTrees, contestedFiles}'
```

A rule for an agent's instruction file:

```markdown
Before you say who changed a file, run `jaguk status --json` in the repository.
A line under `sessions` was written by that session, and `evidence` says how sure the link is.
A line under `unknown` has no author on record: say so, and quote `suspects` if there are any.
Before you start work in a repository, run `jaguk live --json` and read `sharedWorkingTrees` and `contestedFiles`.
```

A longer form of the same guidance is a Claude Code skill in `integrations/claude-code/skills/jaguk/`.
Copy that directory into `~/.claude/skills/` to install it.

## What it reads and what it writes

| Reads                   | From                                                     |
| ----------------------- | -------------------------------------------------------- |
| Claude Code transcripts | `$JAGUK_CLAUDE_DIR`, `$CLAUDE_CONFIG_DIR` or `~/.claude` |
| Codex rollouts          | `$JAGUK_CODEX_DIR`, `$CODEX_HOME` or `~/.codex`          |
| The repository          | `git status`, `git blame`, `git show`, `git log`         |

It writes one file: the index, in `$JAGUK_CACHE_DIR` or `~/.cache/jaguk`.
The index holds prompts, commands and the text of edits, so it is as private as the transcripts.
The file and its directory are readable by their owner only.
Nothing is sent anywhere: the program opens no network connection.
Git is only read.

The index keeps a record after its transcript is deleted.
Claude Code removes old transcripts, so the index can answer for longer than the transcripts can.
A new version of `jaguk` keeps those records where it can: when only the reading of a stored command changes, the index is brought up to date in place, and the transcripts that are still there are read again at the next run.
Delete the index to forget: `jaguk index --rebuild` reads again whatever transcripts remain.

## Limits

- A session can only be named for what its transcript holds. A file changed by a formatter, a code generator, `git checkout` or a person has no edit record. `jaguk` reports such lines as unknown and lists the commands that could explain them. It does not guess.
- Codex is read through the `FileChange` records that Codex CLI writes for each applied patch. A rollout in an older format yields prompts and commands, and no edits.
- A shell command is recorded when it starts. The list of suspects is the list of commands that started shortly before a file's last write, not proof of which one wrote it.
- A session on another machine left no transcript here. Its lines show as git history only.
- `live` sees the files that sessions edited with Edit, Write or a patch. A file changed only through the shell does not appear in a session's recent files.
- A line shorter than a few characters, such as `}`, is credited by its position among its neighbours. After heavy rewriting by hand, such a line can stay unknown.
- A shell command is read, not run. A file written into a directory that only the shell knows, such as `cd "$(mktemp -d)"` or a path in a variable from outside the command line, is not taken for this file, and a write that really went to this file through such a path stays unknown.
- A formatter that changes more than spacing, quotes, commas and parentheses makes a line unknown. `a+b` rewritten as `a + b` is such a change.
- A Write that a transcript records without its patch, as a subagent's transcript does, holds the whole file. Its lines that are in no revision yet are credited only when an older record of the whole file shows which of them are new. Without one they stay unknown, because a person may have typed them just before the Write.
- A script that writes the same new line into two files holds the line twice. To `jaguk` that looks like a script that looked for the line, and the line stays unknown in both files.
- A script that holds a line only to find its place, as in `mark = "a\n"` and an insert after `mark`, is credited with that line when git does not date the line before the script ran. `scripted` says that the text was in a script that could write the file, not that the script was the first to write it.
- A script is read, not run, and only plain forms are read: a full path, a name that is opened as it stands, and a name joined to a directory or to a constant. For any other form, a script that also names another directory is credited with nothing, so some lines that it did write here stay unknown. When the directory comes from outside, as in `root = sys.argv[1]`, or is written as a relative path, the directory where the command ran decides, and a run in this checkout that wrote elsewhere can be credited here.
- A script that goes to a directory which it does not write out, as in `os.chdir(target)`, is credited only for a file that it names by its full path.
- A command line with a here-document whose end word cannot be read is credited with nothing.
- A removed worktree in a sibling directory, such as `repo-feature`, is recognised only when the `git worktree add` that made it is on record with its path written out. A path that came from a variable defined outside that command line is not guessed.

## Development

```bash
node --disable-warning=ExperimentalWarning --test "test/**/*.test.ts"
node_modules/.bin/tsc --noEmit
node_modules/.bin/prettier --check "src/**/*.ts" "test/**/*.ts"
```

The tests use invented transcripts only.
`test/e2e.test.ts` builds the invented project and asks the command line for JSON, as a script would.

## License

MIT
