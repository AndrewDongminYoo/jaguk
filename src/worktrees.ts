import { readCommand, resolveIn } from "./shell.ts";
import type { Store } from "./store.ts";

export interface WorktreeAdd {
  /** The directory that the command made a worktree in. */
  path: string;
  /** The directory that git ran in: the `-C` argument, or the command's working directory. */
  from: string;
}

/**
 * The worktrees that a command line made with `git worktree add`.
 * The line is read as a shell reads it, so a `cd` before the command and the names that the line gives its
 * directories are followed, as in `R=/code/app W=$R-fix git -C $R worktree add -b fix $W`.
 * A command whose directory or path cannot be known is left out.
 */
export function parseWorktreeAdds(command: string, cwd: string): WorktreeAdd[] {
  const out: WorktreeAdd[] = [];
  for (const segment of readCommand(command, cwd)) {
    const argv = segment.argv;
    if (!/^(?:.*\/)?git$/.test(argv[0] ?? "")) continue;
    let from = segment.dir;
    let i = 1;
    for (; i < argv.length && argv[i]!.startsWith("-"); i++) {
      if (argv[i] === "-C") from = argv[i + 1] === undefined ? null : resolveIn(from, argv[i + 1]!);
      if (argv[i] === "-C" || argv[i] === "-c") i++;
    }
    if (argv[i] !== "worktree" || argv[i + 1] !== "add" || from === null) continue;
    let word: string | null = null;
    for (let j = i + 2; j < argv.length; j++) {
      const a = argv[j]!;
      // These options take a value. Every other option stands alone.
      if (a === "-b" || a === "-B" || a === "--reason" || a === "--orphan") j++;
      else if (!a.startsWith("-")) {
        word = a;
        break;
      }
    }
    const path = word === null ? null : resolveIn(from, word);
    if (path !== null) out.push({ path, from });
  }
  return out;
}

const cache = new WeakMap<Store, { generation: number; known: Map<string, string[]> }>();

/**
 * Every worktree that a session on record made, with the directory that git ran in.
 * A worktree that has been removed cannot be asked which repository it belonged to. The command that made it can.
 */
export function recordedWorktrees(store: Store): Map<string, string[]> {
  const cached = cache.get(store);
  if (cached && cached.generation === store.generation) return cached.known;
  const known = new Map<string, string[]>();
  for (const cmd of store.worktreeCommands()) {
    for (const add of parseWorktreeAdds(cmd.command, cmd.cwd)) {
      const list = known.get(add.path);
      if (list) list.push(add.from);
      else known.set(add.path, [add.from]);
    }
  }
  cache.set(store, { generation: store.generation, known });
  return known;
}
