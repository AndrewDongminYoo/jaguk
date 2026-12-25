import { homedir } from "node:os";
import { join } from "node:path";

export interface Roots {
  /** Claude Code's config directory. Transcripts are under `projects/`. */
  claude: string;
  /** Codex's home directory. Rollouts are under `sessions/`. */
  codex: string;
  /** Where the index lives. */
  cache: string;
}

export function resolveRoots(env: NodeJS.ProcessEnv = process.env): Roots {
  const home = homedir();
  return {
    claude: env.JAGUK_CLAUDE_DIR || env.CLAUDE_CONFIG_DIR || join(home, ".claude"),
    codex: env.JAGUK_CODEX_DIR || env.CODEX_HOME || join(home, ".codex"),
    cache: env.JAGUK_CACHE_DIR || join(env.XDG_CACHE_HOME || join(home, ".cache"), "jaguk"),
  };
}

export const indexFile = (roots: Roots): string => join(roots.cache, "index.sqlite");
