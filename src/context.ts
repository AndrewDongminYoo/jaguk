import { updateIndex } from "./indexer.ts";
import type { IndexStats } from "./indexer.ts";
import { liveIds, liveSessions } from "./live.ts";
import type { LiveSession } from "./live.ts";
import { indexFile, resolveRoots } from "./paths.ts";
import type { Roots } from "./paths.ts";
import { Store } from "./store.ts";

export interface Context {
  roots: Roots;
  store: Store;
  stats: IndexStats | null;
  live: LiveSession[];
  liveIds: Set<string>;
}

/** Opens the index and, unless told not to, reads whatever the transcripts gained since the last run. */
export function openContext(options: { update?: boolean; quiet?: boolean } = {}): Context {
  const roots = resolveRoots();
  const store = new Store(indexFile(roots));
  let stats: IndexStats | null = null;
  if (options.update !== false && !process.env.JAGUK_NO_INDEX) {
    const tty = Boolean(process.stderr.isTTY) && !options.quiet;
    let shown = false;
    let last = 0;
    stats = updateIndex(store, roots, {
      onProgress: (done, total) => {
        if (!tty || total < 64 << 20) return;
        const now = Date.now();
        if (now - last < 120 && done < total) return;
        last = now;
        shown = true;
        const pct = Math.min(100, Math.round((done / total) * 100));
        process.stderr.write(`\r\x1b[2K  reading ${(total / 1e9).toFixed(2)} GB of session transcripts… ${pct}%`);
      },
    });
    if (shown) process.stderr.write("\r\x1b[2K");
    if (stats.busy && !options.quiet) {
      process.stderr.write("jaguk: another process is updating the index; this answer may miss the newest edits.\n");
    }
  }
  const live = liveSessions(roots, store);
  return { roots, store, stats, live, liveIds: liveIds(live) };
}
