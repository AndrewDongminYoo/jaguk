import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { SHORT_PROMPT, lastQuestion } from "./answers.ts";
import { countChanges, parseUnifiedDiff } from "./patch.ts";
import { readLines } from "./reader.ts";
import { cleanPrompt, clipCommand } from "./scan-claude.ts";
import { emptyState } from "./types.ts";
import type { CmdRec, EditRec, PromptRec, ScanResult, ScanState, SessionRec } from "./types.ts";

const N_META = Buffer.from('"type":"session_meta"');
const N_TURN = Buffer.from('"type":"turn_context"');
const N_CHANGE = Buffer.from('"FileChange"');
const N_USER = Buffer.from('"UserMessage"');
const N_AGENT = Buffer.from('"AgentMessage"');
const N_EXEC = Buffer.from('"CommandExecution"');

function localPath(value: unknown): string {
  if (typeof value !== "string") return "";
  if (!value.startsWith("file://")) return value;
  try {
    return fileURLToPath(value);
  } catch {
    return value;
  }
}

/**
 * Reads one Codex rollout from `offset`.
 * It reads the `FileChange` items that Codex CLI writes for each applied patch; rollouts older than that format yield no edits.
 */
export function scanCodex(path: string, offset: number, prev: ScanState | null): ScanResult {
  const state: ScanState = prev ? { ...prev } : emptyState();
  if (state.sessionId === null) {
    const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(basename(path));
    state.sessionId = m ? m[1]! : basename(path, ".jsonl");
  }
  const id = state.sessionId;
  const session: SessionRec = {
    id,
    agent: "codex",
    cwd: state.cwd,
    branch: null,
    title: null,
    model: state.model,
    firstTs: 0,
    lastTs: 0,
  };
  const prompts: PromptRec[] = [];
  const edits: EditRec[] = [];
  const cmds: CmdRec[] = [];
  let seen = false;

  const stamp = (o: Record<string, unknown>): number => {
    const ts = typeof o.timestamp === "string" ? Date.parse(o.timestamp) : NaN;
    if (Number.isNaN(ts)) return 0;
    if (session.firstTs === 0 || ts < session.firstTs) session.firstTs = ts;
    if (ts > session.lastTs) session.lastTs = ts;
    seen = true;
    return ts;
  };

  const onLine = (line: Buffer): void => {
    const head = line.subarray(0, 160);
    const isMeta = head.indexOf(N_META) !== -1;
    const isTurn = !isMeta && head.indexOf(N_TURN) !== -1;
    const wanted =
      isMeta ||
      isTurn ||
      line.indexOf(N_CHANGE) !== -1 ||
      line.indexOf(N_USER) !== -1 ||
      line.indexOf(N_AGENT) !== -1 ||
      line.indexOf(N_EXEC) !== -1;
    if (!wanted) return;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line.toString("utf8")) as Record<string, unknown>;
    } catch {
      return;
    }
    const payload = o.payload as Record<string, unknown> | undefined;
    if (!payload) return;
    const ts = stamp(o);

    if (o.type === "session_meta") {
      if (typeof payload.cwd === "string") session.cwd = state.cwd = payload.cwd;
      return;
    }
    if (o.type === "turn_context") {
      if (typeof payload.model === "string") session.model = state.model = payload.model;
      if (typeof payload.cwd === "string" && session.cwd === null) session.cwd = state.cwd = payload.cwd;
      return;
    }
    if (o.type !== "event_msg" || payload.type !== "item_completed") return;
    const item = payload.item as Record<string, unknown> | undefined;
    if (!item) return;

    const words = (): string =>
      (Array.isArray(item.content) ? (item.content as Array<{ type?: unknown; text?: unknown }>) : [])
        .filter((c) => /^text$/i.test(String(c?.type)) && typeof c.text === "string")
        .map((c) => c.text as string)
        .join("\n");

    if (item.type === "AgentMessage") {
      // A message without a sentence asks nothing, and what was asked before it is no longer the last word.
      state.said = lastQuestion(words()) ?? undefined;
      return;
    }

    if (item.type === "UserMessage" && Array.isArray(item.content)) {
      const raw = words();
      const text = cleanPrompt(raw);
      if (text === null) return;
      state.promptSeq += 1;
      const said = text.length <= SHORT_PROMPT ? (state.said ?? null) : null;
      state.said = undefined;
      prompts.push({ seq: state.promptSeq, sessionId: id, ts, text, said, sub: null });
      return;
    }

    if (item.type === "CommandExecution" && Array.isArray(item.command)) {
      const argv = item.command as unknown[];
      const command = String(argv.length >= 3 && /sh$/.test(String(argv[0])) ? argv.at(-1) : argv.join(" "));
      cmds.push({
        sessionId: id,
        ts,
        cwd: localPath(item.cwd) || state.cwd || "",
        command: clipCommand(command),
        promptSeq: state.promptSeq,
        model: state.model,
      });
      return;
    }

    if (item.type === "FileChange" && item.status === "completed" && item.changes && typeof item.changes === "object") {
      for (const [file, change] of Object.entries(item.changes as Record<string, Record<string, unknown>>)) {
        if (!change || typeof change !== "object") continue;
        const base = {
          sessionId: id,
          sub: null,
          ts,
          promptSeq: state.promptSeq,
          model: state.model,
          tool: "apply_patch",
        };
        const diff = typeof change.unified_diff === "string" ? change.unified_diff : "";
        if (change.type === "delete") {
          edits.push({ ...base, path: file, kind: "delete", added: 0, removed: 0, hunks: null, content: null });
          continue;
        }
        const hunks = parseUnifiedDiff(diff);
        const { added, removed } = countChanges(hunks);
        const target = typeof change.move_path === "string" ? change.move_path : file;
        if (change.type === "add") {
          const text =
            hunks.length > 0
              ? hunks.flatMap((h) => h.lines.filter((l) => l[0] === "+").map((l) => l.slice(1))).join("\n")
              : typeof change.content === "string"
                ? change.content
                : diff;
          edits.push({
            ...base,
            path: target,
            kind: "create",
            added: added || text.split("\n").length,
            removed: 0,
            hunks: null,
            content: text,
          });
          continue;
        }
        if (hunks.length === 0) continue;
        edits.push({ ...base, path: target, kind: "update", added, removed, hunks, content: null });
      }
    }
  };

  const end = readLines(path, offset, onLine);
  return { offset: end, state, sessions: seen || prev === null ? [session] : [], prompts, edits, cmds };
}
