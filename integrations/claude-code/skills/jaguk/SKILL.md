---
name: jaguk
description: Use when a file changed and you did not change it, before you say who changed a file or a line, before you start work in a repository where other agent sessions may be running, or when you must find the session and the prompt behind a commit. Reads local Claude Code and Codex transcripts through the `jaguk` command. Not for code review, and not a replacement for `git blame` on history that no session on this machine wrote.
---

# jaguk

`jaguk` links each line of a file to the agent session that wrote it and to the prompt that the session had been given.
It reads the transcripts on this machine and it writes nothing but its own index.
Use `--json` and read the fields. Do not parse the text output.

## When a file changed under you

The harness says "modified by the user or by a linter". That message does not name an author.

```bash
jaguk status --json
```

For each file in `files`:

- `sessions` maps a session id to the number of uncommitted lines that the session wrote.
- `unknown` lists the lines that nothing on record wrote.
- `suspects` lists commands that sessions were running when the file was last written. A suspect is a lead, not proof.
- `lastWriteRecorded: true` means that the newest write to the file is a recorded edit, so the unknown lines are older than that.

Report what the output says:

- A line under `sessions`: "session `<id>` wrote it", and add the prompt from `sessions[].prompts`. Where `answers` is set, the prompt was only a reply such as "yes": quote the question in `answers` too.
- A line under `unknown` with suspects: "nothing on record wrote it; `<command>` was running then".
- A line under `unknown` without suspects: "nothing on record wrote it: a person, an editor or a hook".

Do not write "the user changed it" unless the user said so.

## Before you say who wrote a line

```bash
jaguk blame path/to/file -L 40,60 --json
```

Each line has `session`, `evidence` and `commit`.
`evidence` says how sure the link is.

| `evidence`  | Say                                                                  |
| ----------- | -------------------------------------------------------------------- |
| `exact`     | The session wrote this line.                                         |
| `shifted`   | The session wrote this line. Other changes moved it.                 |
| `restyled`  | The session wrote this line. A formatter changed its form.           |
| `elsewhere` | The session wrote this text in another checkout, such as a worktree. |
| `scripted`  | The session ran a script or shell command that holds this text.      |
| `null`      | No session on record. With `commit: null` the line is not committed. |

## Before you start work in a repository

```bash
jaguk live --json
```

- `sharedWorkingTrees` lists working trees that more than one running session uses. If yours is one of them, work in a worktree, or tell the user.
- `contestedFiles` lists files that two sessions edited recently. Do not edit a file with `committed: false` that another running session edited, unless the user asked you to.

## When you must explain a commit

```bash
jaguk why <rev> --json
jaguk log -n 20 --json
```

`sessions[].prompts` holds the requests that led to the commit's lines, with the number of lines for each.
`noSession` counts the added lines that no session on record wrote.

## Limits

- A session on another machine left no transcript here.
- A formatter, a code generator, `git checkout` and a person leave no edit record. Their lines are `unknown`.
- The index holds private prompts. Do not copy a prompt into a commit message, an issue or a document unless the user asks.
