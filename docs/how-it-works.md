# How jaguk works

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

## When the prompt is only "yes"

Much work is proposed by the agent, and the person only agrees. Such a prompt says nothing about the lines that it led to.
For a prompt of up to 200 characters, `jaguk` keeps the last question in the agent's message before it, or the first sentence of that message when it asked nothing.
The question is shown with a prompt that is an answer:

- a prompt of up to 12 characters;
- one of up to 25 characters, when the agent had asked a question;
- one of up to 80 characters that begins like an answer, such as "OK, but …". `src/answers.ts` lists the beginnings for English, Korean and a few other languages.

The JSON output has the question in `answers`, next to the prompt.
An answer that was given by choosing an option in a menu is not a prompt in the transcript, so the lines after it stay with the prompt before the menu.

## How the authors were checked

In December 2026, version 0.1 was checked on ten repositories of its author.
The sample was 474 random lines that `jaguk` gave an author: 274 from edits and 200 from scripts.
Each line had 30 characters or more and stood once in its file.
A separate script searched the raw transcripts for the text of each line, without `jaguk`, and listed the sessions that had written it.

| What the search found                                                                      | Lines |
| ------------------------------------------------------------------------------------------ | ----: |
| One session wrote this text, and `jaguk` had named it                                      |   343 |
| Several sessions wrote it, and `jaguk` had named one of them                               |   118 |
| No session with exactly this text in a form that the script could read, or a different one |    13 |

At least 100 of the 118 are copies: a resumed session carries the records of the earlier one, with the same times.
`jaguk` can name either of the two.
In most of the others, the same common line had been written earlier in another project.
The 13 were looked at one by one. The named session had written or changed each of those lines in that file, with other quotes, spacing or indentation than the script looked for.

What this check does not show:

- It reads the same transcripts as `jaguk`, so it cannot find a person who typed the same text again.
- Short lines such as `}` and lines that repeat in a file were not in the sample. They are credited by their neighbours, which is weaker.
- Lines that `jaguk` calls unknown were not in the sample, so it says nothing about authors that were missed.

## What it reads and what it writes

| Reads                   | From                                                     |
| ----------------------- | -------------------------------------------------------- |
| Claude Code transcripts | `$JAGUK_CLAUDE_DIR`, `$CLAUDE_CONFIG_DIR` or `~/.claude` |
| Codex rollouts          | `$JAGUK_CODEX_DIR`, `$CODEX_HOME` or `~/.codex`          |
| The repository          | `git status`, `git blame`, `git show`, `git log`         |

It writes one file: the index, in `$JAGUK_CACHE_DIR` or `~/.cache/jaguk`.
The index holds prompts, the questions that short prompts answer, commands and the text of edits, so it is as private as the transcripts.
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
