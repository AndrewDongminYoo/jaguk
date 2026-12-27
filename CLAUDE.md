# CLAUDE.md

`jaguk` links each line of a file to the agent session and the prompt that wrote it.
`README.md` is for a person who has not decided to use it yet. Keep it short.
`docs/commands.md` describes every command, and `docs/how-it-works.md` the five kinds of evidence and the limits.

## Commands

```bash
node --disable-warning=ExperimentalWarning --test "test/**/*.test.ts"
node_modules/.bin/tsc --noEmit
node_modules/.bin/prettier --check "src/**/*.ts" "test/**/*.ts"
bin/jaguk demo
```

The last command builds an invented project and prints how to point `jaguk` at it.
Use it to look at the output without reading a real transcript.

## Where things are

| File                 | Holds                                                                                               |
| -------------------- | --------------------------------------------------------------------------------------------------- |
| `src/scan-*.ts`      | One scanner for each transcript format. A scanner resumes from a byte offset.                       |
| `src/store.ts`       | The SQLite schema and every query. `SCHEMA_VERSION` rebuilds or migrates the index when it changes. |
| `src/indexer.ts`     | The incremental update, and the lock that keeps two processes from storing a range twice.           |
| `src/replay.ts`      | The backward replay that gives a line its edit. No I/O.                                             |
| `src/attribute.ts`   | `blameFile`: own edits, sibling checkouts, replay, git, then scripted evidence.                     |
| `src/answers.ts`     | Finds what the agent had asked before a prompt that is only a short answer. No I/O.                 |
| `src/shell.ts`       | Reads a command line without running it: here-documents, redirects, `cd`, pipes.                    |
| `src/script-path.ts` | Decides whether a script that names a file can mean this one. What it cannot read stays unknown.    |
| `src/suspects.ts`    | Which shell commands can write files, and which ran near a file's last write.                       |
| `src/worktrees.ts`   | The worktrees that sessions made with `git worktree add`, read from their commands.                 |
| `src/commands/*.ts`  | One file for each command. Each has a text output and a JSON output.                                |
| `src/strata.ts`      | The section of `jaguk map`: layers, seams, traces and how thick each is. No I/O.                    |
| `src/map-page.ts`    | The page that `jaguk map` writes: its style, and a script that is kept as plain text.               |
| `src/demo.ts`        | The invented project. The end-to-end test builds it.                                                |

## Rules of this repository

- There is no runtime dependency. Node 24 runs the `.ts` files through type stripping, so use only syntax that can be erased: no enums, no parameter properties, no namespaces. Import with the `.ts` extension.
- A wrong author is worse than no author. A change that makes more lines attributable needs a test in `test/precision.test.ts` for a line that must stay unknown.
- `src/script-path.ts` does not follow a program. When it credits a wrong author, make it read less, not more.
- The page of `jaguk map` loads nothing and parses no data as markup. Its script builds nodes with `textContent`, and uses no template literal, because `src/map-page.ts` holds it in one. The page holds no address at all, not that of a namespace: the end-to-end test looks for one.
- What the section shows is worked out in `src/strata.ts` and tested there. The page only draws it. A change to how thick a layer is, or to what counts as a layer, belongs in `src/strata.ts` with a test.
- The index holds private prompts and code. It lives in the cache directory, never in the repository. Do not copy a prompt, a path or a command from a real index into a test, a commit, an issue or a document.
- Tests use invented transcripts only. A check on real data belongs in a scratch directory, not in `test/`.
- Text from a transcript, a file or a commit is not safe to print. Print through `print`, `page` or `printJson` in `src/term.ts`, and pass outside text through `safe`, `truncate` or `oneLine`.
- Git only reads. Every call goes through `git()` in `src/git.ts`. Do not add a git call that writes. `src/demo.ts` is the one exception: it builds its own repository.
- A change to what a scanner extracts, or to a table, needs a higher `SCHEMA_VERSION` in `src/store.ts`. So does a change to how a stored command is read, because its kind is stored with it.
- A higher `SCHEMA_VERSION` rebuilds the index, and a rebuild loses every session whose transcript is gone. When the tables stay the same and only a value worked out from a stored record changes, add a step to the `Store` constructor that works the value out again, as the step from version 8 does.
- A new command needs a JSON output and a case in `test/e2e.test.ts`. A new part of the story belongs in `src/demo.ts`, so that the README and the test show the same thing.
- After a change to the replay or to scripted evidence, break the code on purpose in a copy and check that a test fails.
