# jaguk

`git blame` stops at the commit.
`jaguk` goes on to the agent session and the prompt.

You open a file that an agent wrote last month, and one line looks odd.
`git blame` says that you committed it.
What you want to know is what you had asked for.

```log
$ jaguk blame src/timer.ts

  A █████████                  14 lines  39%  claude opus-5-6 · a11ce000 · Dec 25 21:00 → 22:59
   11 ↳ “Add a pause button. Pausing must not lose the remaining time.”
    3 ↳ “Yes, do that.” ← “Shall I let the caller pass seconds too, and mark the button as pressed while…”
  …
  15 A$         ┃   let remaining = options.seconds ?? minutes * 60;
  16 A  002b146 │   let paused = false;
```

Line 16 is there because you had asked session A for a pause button.
Line 15 came from the same session later, through a shell script (`$`), and is not committed yet (`┃`).
There you had only said yes, so `jaguk` shows what the agent had asked (`←`).
(The output is shortened. [Here is all of it](docs/commands.md#blame).)

Claude Code and Codex already keep a transcript of every session on your disk.
`jaguk` (자국, Korean for the mark that a hand leaves) joins those transcripts to the lines of your files.

**The transcripts do not stay.**
Claude Code deletes them [after 30 days by default](https://code.claude.com/docs/en/settings-reference).
Any `jaguk` command first indexes what is there, and the index remembers it after the transcript is gone.
So the history that you can ask about begins about 30 days before your first run.

## What else it answers

### Which of my agents wrote this, now that the worktree is gone?

One agent worked in a worktree. You merged its branch and removed the worktree.

```log
$ jaguk blame src/timer.ts

  B ██                          3 lines   8%  claude fable-5-2 · c4a12000 · Dec 25 22:13
      3 written in another checkout
      ↳ “Play a chime when the tea is ready. Work in a worktree so the pause work is not disturbed.”
  …
   1 B↗ 6508435 │ import { chime } from "./chime.ts";
```

The edit is on record for a path that no longer exists.
`jaguk` knows from the `git worktree add` in the transcript that it was a checkout of this repository (`↗`).
A search through the transcripts would find the text, and not whether it is the version that survived.

### What changed this file?

A line changed, and no recorded edit explains it.
`jaguk status` looks at when the file was last written, and at what your sessions were running then.

```log
$ jaguk status
  …
    src/timer.ts:11
      last written Dec 25 23:28:40, and no Edit or Write ran then
      23:28:38  B  sed -i '' 's/DEFAULT_MINUTES = 3/DEFAULT_MINUTES = 4/' src/timer.… ← in-place edit
```

The command is named as a suspect and not as the author, because it does not hold the whole line.

### Which prompts are behind this commit?

```log
$ jaguk why 002b146

  002b146  feat: pause and resume the timer
  Mina Park · Dec 25 21:10 · +26 lines in 2 files

  A ████████████████████████   26 lines 100%  claude opus-5-6 · a11ce000 · Dec 25 21:00 → 21:02
      ↳ “Add a pause button. Pausing must not lose the remaining time.”

  src/pause.ts    +15  ████████████  A 15
  src/timer.ts    +11  ████████████  A 11
```

To read the whole conversation, take the session id to `claude --resume`.

### Are two agents in each other's way?

`jaguk live` shows the sessions that are running now.
It warns when two of them share one working tree, or when two sessions edited one file that is not committed.

```log
  ⚠ A and B share one working tree: tea-timer (main)
  ⚠ tea-timer/src/format.test.ts
      B 23:03  ·  A 21:40  not committed
```

Sessions in separate worktrees are not in each other's way, so they give no warning.

### What did all those sessions build?

![An invented project cut open: three layers of earth over pale stone, with the prompts that left the most lines in the margin](docs/map.jpg)

`jaguk map` draws the whole repository as a cut through the ground.
Each layer is one session, and older sessions lie deeper.
The pale stone is code with no session on record.
Each red mark is a prompt, placed where it left the most lines.
Below the picture, the page shows every file line by line, so it is a way back into a project that you have not opened for a while.

This is a real repository, [sfoglina](https://github.com/AndrewDongminYoo/sfoglina): ten sessions in four weeks, and 29,682 lines.

![The section of sfoglina: nine layers of earth and one seam over pale stone, with six prompts in Korean in the margin](docs/map-sfoglina.jpg)

Mark 2 is a prompt that only says "Yes, good. Please start.", and it left 2,156 lines.
After the arrow stands what the agent had asked: whether to start the first stage of the design document.

## Try it

```bash
brew install AndrewDongminYoo/tap/jaguk
jaguk demo
```

`jaguk demo` builds the invented project from this page and prints the commands to explore it.
It does not read your transcripts.

Then go to one of your own repositories:

```bash
jaguk                 # who wrote what is not committed yet
jaguk blame <file>    # who wrote each line
jaguk why <commit>    # which prompts are behind a commit
jaguk live            # who is running now, and where they collide
jaguk map --open      # the picture above, for your repository
```

[All commands and options](docs/commands.md)

Without Homebrew, you need Node.js 24 or later on macOS or Linux.
There is nothing to build and nothing else to install:

```bash
git clone https://github.com/AndrewDongminYoo/jaguk.git
export PATH="$PWD/jaguk/bin:$PATH"
```

Run `jaguk index` at least once a month to keep the sessions of a quiet project.

## Your transcripts stay yours

- **`jaguk` sends nothing.** It opens no network connection, and the page that `map` writes loads nothing. When you let an agent run it, the agent reads the output, and that holds your prompts.
- **Your repository and your transcripts are only read.** `jaguk` writes its index to `~/.cache/jaguk`, and its maps next to it.
- **The index is private.** It holds prompts, short questions from the agent, and code, and its file is readable by your user account only.
- **To remove everything,** delete `~/.cache/jaguk`, and run `brew uninstall jaguk` or delete the clone.

## Can you trust the answer?

A wrong author is worse than no author, so `jaguk` says "unknown" when the evidence is thin.
Every line also says how it was linked: by a recorded edit, through a formatter that changed its shape, from another worktree, or by a script that holds its text.
[How a line gets its author](docs/how-it-works.md) explains each one.

**Is the author right?**
I took 474 random lines that had an author, 274 from edits and 200 from scripts, in ten repositories.
A separate script then searched the raw transcripts for each line, without `jaguk`.
For 343 lines (72%), only one session had ever written the text, and it was the one that `jaguk` had named.
The other lines were less clear, and for none of them did another session fit better.
[How the check was made, and what it cannot find](docs/how-it-works.md#how-the-authors-were-checked)

**How many lines get an author?**
These three small repositories were written mostly with agents, so expect less in an older one:

| Repository                                                 |  Lines | From a recorded edit | From a script | No session found |
| ---------------------------------------------------------- | -----: | -------------------: | ------------: | ---------------: |
| [naite](https://github.com/AndrewDongminYoo/naite)         |  6,161 |                  73% |           24% |               3% |
| [jaguk](https://github.com/AndrewDongminYoo/jaguk)         | 11,337 |                  63% |           27% |              10% |
| [homefield](https://github.com/AndrewDongminYoo/homefield) | 11,102 |                  62% |           24% |              14% |

**How fast is it?**
On a Mac with 12 cores, the first run read 6.4 GB of transcripts in 38 seconds and made an index of 118 MB.
After that, `status` and `blame` took under a second.

## What it cannot do

- It knows Claude Code and Codex. It does not read Cursor, Copilot or other agents.
- It knows this machine. Your teammates' lines, and sessions whose transcripts were deleted before the first run, show as git history only.
- A line from a script is a weaker claim than a line from an edit. A script that ran here and wrote to another directory can still be credited by mistake.
- The transcript formats belong to Claude Code and Codex. An update of either can break the reading.
- This is version 0.2. Windows is not tested.

[The full list of limits](docs/how-it-works.md#limits)

## Let your agents ask

An agent that finds a changed file often says "the user changed it", also when another session did.
Every command except `demo` has a `--json` output, so an agent can check first.
Put this in your `CLAUDE.md` or `AGENTS.md`:

```markdown
Before you say who changed a file, run `jaguk status --json` in the repository.
A line under `sessions` was written by that session. `jaguk blame <file> --json` gives the `evidence` for each line.
A line under `unknown` has no author on record: say so, and quote `suspects` if there are any.
Before you start work in a repository, run `jaguk live --json` and read `sharedWorkingTrees` and `contestedFiles`.
```

There is also a Claude Code skill: copy `integrations/claude-code/skills/jaguk/` into `~/.claude/skills/`.

## Report a wrong author

A line with the wrong author is the most useful bug report.
Describe how the line was written, and leave out private prompts and code.
To work on the code, run `bun install`, then `npm test`. The tests use invented transcripts only.

## License

MIT
