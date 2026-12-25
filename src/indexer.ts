import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Roots } from "./paths.ts";
import { scanClaude } from "./scan-claude.ts";
import { scanCodex } from "./scan-codex.ts";
import type { SourceRow, Store } from "./store.ts";
import type { Agent, ScanResult } from "./types.ts";

export interface IndexStats {
  /** Transcripts found on disk. */
  found: number;
  /** Transcripts that had new bytes. */
  scanned: number;
  bytes: number;
  edits: number;
  prompts: number;
  cmds: number;
  ms: number;
  /** Another process was writing the index, and this run stopped before it read everything. */
  busy: boolean;
}

interface Task {
  path: string;
  agent: Agent;
  size: number;
  mtime: number;
  existing: SourceRow | undefined;
  from: number;
}

function listJsonl(dir: string, keep: (rel: string) => boolean): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const rel of readdirSync(dir, { recursive: true }) as string[]) {
    if (rel.endsWith(".jsonl") && keep(rel)) out.push(join(dir, rel));
  }
  return out;
}

/** The subagent type recorded next to a subagent transcript, or null for a main transcript. */
function subagentType(path: string): string | null {
  if (!path.includes("/subagents/")) return null;
  try {
    const meta = JSON.parse(readFileSync(path.replace(/\.jsonl$/, ".meta.json"), "utf8")) as { agentType?: unknown };
    if (typeof meta.agentType === "string" && meta.agentType !== "") return meta.agentType;
  } catch {
    // No meta file: the transcript is still a subagent's.
  }
  return "subagent";
}

function scan(task: Task): ScanResult {
  const prev = task.from > 0 ? (task.existing?.state ?? null) : null;
  return task.agent === "claude"
    ? scanClaude(task.path, task.from, prev, subagentType(task.path))
    : scanCodex(task.path, task.from, prev);
}

/**
 * Brings the index up to date with the transcripts on disk.
 * A transcript only grows, so a known one is read from where the last run stopped.
 * Records of a transcript that has since been deleted stay in the index.
 */
export function updateIndex(
  store: Store,
  roots: Roots,
  options: { onProgress?: (doneBytes: number, totalBytes: number) => void } = {},
): IndexStats {
  const started = performance.now();
  const known = store.sources();
  const files: Array<[string, Agent]> = [
    ...listJsonl(join(roots.claude, "projects"), () => true).map((p): [string, Agent] => [p, "claude"]),
    ...listJsonl(join(roots.codex, "sessions"), (rel) => rel.includes("rollout-")).map((p): [string, Agent] => [
      p,
      "codex",
    ]),
  ];

  const tasks: Task[] = [];
  let total = 0;
  for (const [path, agent] of files) {
    let size: number;
    let mtime: number;
    try {
      const st = statSync(path);
      size = st.size;
      mtime = Math.floor(st.mtimeMs);
    } catch {
      continue;
    }
    const existing = known.get(path);
    if (existing && existing.size === size && existing.mtime === mtime) continue;
    // A transcript that shrank was rewritten. Read it again from the start.
    const from = existing && size >= existing.offset ? existing.offset : 0;
    tasks.push({ path, agent, size, mtime, existing, from });
    total += size - from;
  }

  const stats: IndexStats = {
    found: files.length,
    scanned: 0,
    bytes: 0,
    edits: 0,
    prompts: 0,
    cmds: 0,
    ms: 0,
    busy: false,
  };

  // Two processes may index at once, for example two agents that both ask who changed a file.
  // Each batch is read and stored under the write lock, and each transcript's offset is read again inside it,
  // so that no byte range is stored twice.
  const batches: Task[][] = [];
  let batch: Task[] = [];
  let batchBytes = 0;
  for (const task of tasks) {
    batch.push(task);
    batchBytes += task.size - task.from;
    if (batch.length >= 64 || batchBytes > 256 << 20) {
      batches.push(batch);
      batch = [];
      batchBytes = 0;
    }
  }
  if (batch.length > 0) batches.push(batch);

  let done = 0;
  try {
    for (const group of batches) {
      store.transaction(() => {
        for (const planned of group) {
          const existing = store.source(planned.path);
          done += planned.size - planned.from;
          if (existing && existing.size === planned.size && existing.mtime === planned.mtime) continue;
          const task: Task = {
            ...planned,
            existing,
            from: existing && planned.size >= existing.offset ? existing.offset : 0,
          };
          let result: ScanResult;
          try {
            result = scan(task);
          } catch {
            continue;
          }
          if (existing && task.from === 0) store.forget(existing.id);
          store.apply(task.path, task.agent, task.size, task.mtime, result, existing);
          stats.scanned += 1;
          stats.bytes += task.size - task.from;
          stats.edits += result.edits.length;
          stats.prompts += result.prompts.length;
          stats.cmds += result.cmds.length;
          options.onProgress?.(done, total);
        }
      });
    }
  } catch (e) {
    // Another process holds the write lock for longer than the timeout. Answer from the index as it is.
    if (!/busy|locked/i.test(String((e as Error).message))) throw e;
    stats.busy = true;
  }
  stats.ms = Math.round(performance.now() - started);
  return stats;
}
