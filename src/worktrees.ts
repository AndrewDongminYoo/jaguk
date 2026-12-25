import { resolve } from "node:path";
import type { Store } from "./store.ts";

export interface WorktreeAdd {
  /** The directory that the command made a worktree in. */
  path: string;
  /** The directory that git ran in: the `-C` argument, or the command's working directory. */
  from: string;
}

const unquote = (word: string): string => word.replace(/^(["'])(.*)\1$/, "$2");

/**
 * The worktrees that a command line made with `git worktree add`.
 * A session often names its directories first, as in `R=/code/app W=/code/app-fix git -C $R worktree add -b fix $W`,
 * so assignments on the same command line are filled in. A path that still holds a variable is left out.
 */
export function parseWorktreeAdds(command: string, cwd: string): WorktreeAdd[] {
  const vars = new Map<string, string>();
  for (const m of command.matchAll(/(?:^|[\s;&(])([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s;&|]+)/g)) {
    vars.set(m[1]!, unquote(m[2]!));
  }
  const expand = (word: string): string => {
    let out = unquote(word);
    // A variable may be defined with another one, such as W=$R-fix.
    for (let depth = 0; depth < 4 && out.includes("$"); depth++) {
      out = out.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (all: string, name: string) => vars.get(name) ?? all);
    }
    return out;
  };

  const out: WorktreeAdd[] = [];
  const pattern = /\bgit\b((?:\s+-[Cc]\s+\S+|\s+--[\w-]+(?:=\S+)?)*)\s+worktree\s+add\b([^\n;&|]*)/g;
  for (const m of command.matchAll(pattern)) {
    const dir = /-C\s+(\S+)/.exec(m[1]!);
    const from = dir ? expand(dir[1]!) : cwd;
    if (from === "" || from.includes("$")) continue;
    const args = m[2]!.trim().split(/\s+/);
    let path: string | null = null;
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      // These options take a value. Every other option stands alone.
      if (a === "-b" || a === "-B" || a === "--reason" || a === "--orphan") {
        i++;
        continue;
      }
      if (a.startsWith("-") || a === "") continue;
      path = expand(a);
      break;
    }
    if (path === null || path.includes("$") || path.includes("`")) continue;
    out.push({ path: resolve(resolve(cwd || "/", from), path), from: resolve(cwd || "/", from) });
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
