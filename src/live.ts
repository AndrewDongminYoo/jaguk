import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Roots } from "./paths.ts";
import type { Store } from "./store.ts";
import type { Agent } from "./types.ts";

export interface LiveSession {
  agent: Agent;
  sessionId: string;
  pid: number | null;
  cwd: string;
  name: string | null;
  /** "busy", "idle", or "unknown". */
  status: string;
  startedAt: number;
  updatedAt: number;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A Codex rollout written this recently counts as a running session. Codex keeps no registry of processes. */
const CODEX_ACTIVE_MS = 3 * 60_000;

/**
 * Sessions that are running now.
 * Claude Code registers each process under `sessions/<pid>.json`; an entry whose process is gone is ignored.
 */
export function liveSessions(roots: Roots, store: Store, now = Date.now()): LiveSession[] {
  const out: LiveSession[] = [];
  const dir = join(roots.claude, "sessions");
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      if (!/^\d+\.json$/.test(name)) continue;
      try {
        const o = JSON.parse(readFileSync(join(dir, name), "utf8")) as Record<string, unknown>;
        const pid = Number(o.pid);
        if (!Number.isInteger(pid) || typeof o.sessionId !== "string" || !alive(pid)) continue;
        out.push({
          agent: "claude",
          sessionId: o.sessionId,
          pid,
          cwd: typeof o.cwd === "string" ? o.cwd : "",
          name: typeof o.name === "string" ? o.name : null,
          status: typeof o.status === "string" ? o.status : "unknown",
          startedAt: Number(o.startedAt) || 0,
          updatedAt: Number(o.updatedAt ?? o.statusUpdatedAt) || 0,
        });
      } catch {
        // A registry file that is being written is not a session yet.
      }
    }
  }
  const seen = new Set(out.map((s) => s.sessionId));
  for (const source of store.sources().values()) {
    if (source.agent !== "codex" || now - source.mtime > CODEX_ACTIVE_MS || !source.state.sessionId) continue;
    if (seen.has(source.state.sessionId)) continue;
    seen.add(source.state.sessionId);
    const session = store.session(source.state.sessionId);
    out.push({
      agent: "codex",
      sessionId: source.state.sessionId,
      pid: null,
      cwd: session?.cwd ?? source.state.cwd ?? "",
      name: null,
      status: "busy",
      startedAt: session?.firstTs ?? 0,
      updatedAt: source.mtime,
    });
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function liveIds(sessions: LiveSession[]): Set<string> {
  return new Set(sessions.map((s) => s.sessionId));
}
