import { SHORT_PROMPT, lastQuestion } from "./answers.ts";
import { makeHunks, splitLines } from "./patch.ts";
import { readLines } from "./reader.ts";
import { mutatorKind } from "./suspects.ts";
import { MAX_COMMAND, MAX_WRITER_COMMAND, emptyState } from "./types.ts";
import type { CmdRec, EditRec, Hunk, PendingCall, PromptRec, ScanResult, ScanState, SessionRec } from "./types.ts";

const N_PATCH = Buffer.from('"structuredPatch"');
const N_BASH = Buffer.from('"name":"Bash"');
const N_USER = Buffer.from('"type":"user"');
const N_RESULT = Buffer.from('"toolUseResult"');
const N_TITLE = Buffer.from('-title"');
const N_CALLS = ['"name":"Write"', '"name":"Edit"', '"name":"MultiEdit"'].map((s) => Buffer.from(s));
const N_TOOL_RESULT = Buffer.from('"tool_result"');

/** A replace-all edit is undone once for each place it changed. This many places are looked for. */
const REPLACE_ALL_PLACES = 20;

/** More calls than this without a result means that results are not coming. */
const MAX_PENDING = 200;
const N_MODEL = Buffer.from('"message":{"model":"');
const N_HARNESS = Buffer.from("<synthetic>");
const N_TEXT = Buffer.from('"type":"text"');
const N_TIME = Buffer.from('"timestamp":"');

const MAX_PROMPT = 2000;

/** Keeps a command that can write files whole, because a here-document or an inline script may hold the edit itself. */
export function clipCommand(command: string): string {
  let writer = false;
  try {
    // Only as much of the line as would be kept is read.
    writer = command.length > MAX_COMMAND && mutatorKind(command.slice(0, MAX_WRITER_COMMAND)) !== null;
  } catch {
    // A command line that cannot be read is kept short, like one that only reads.
  }
  const limit = writer ? MAX_WRITER_COMMAND : MAX_COMMAND;
  return command.length > limit ? command.slice(0, limit) : command;
}

/** Turns a transcript's user message into the text a person typed, or null when the harness wrote it. */
export function cleanPrompt(raw: string): string | null {
  let text = raw;
  const command = /<command-name>([^<]*)<\/command-name>/.exec(text);
  if (command) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text);
    text = `${command[1]!.trim()} ${args ? args[1]!.trim() : ""}`;
  }
  text = text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<\/?pasted_content[^>]*>/g, "")
    .replace(/\[Image: original[^\]]*\]/g, "")
    .replace(/&#x20;/g, " ")
    .trim();
  if (text === "") return null;
  if (
    /^(<local-command|<task-notification|<bash-|<user-prompt-submit-hook|Caveat: The messages below|\[Request interrupted)/.test(
      text,
    )
  ) {
    return null;
  }
  return text.length > MAX_PROMPT ? text.slice(0, MAX_PROMPT) : text;
}

function countLines(text: string): number {
  if (text === "") return 0;
  let n = 1;
  for (let i = text.indexOf("\n"); i !== -1 && i < text.length - 1; i = text.indexOf("\n", i + 1)) n++;
  return n;
}

function messageText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object") {
      const b = block as { type?: unknown; text?: unknown };
      if (b.type === "tool_result") return null;
      if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : null;
}

/**
 * Reads one Claude Code transcript from `offset`.
 * `sub` is the subagent type when the file is a subagent transcript.
 */
export function scanClaude(path: string, offset: number, prev: ScanState | null, sub: string | null): ScanResult {
  const state: ScanState = prev ? { ...prev } : emptyState();
  const sessions = new Map<string, SessionRec>();
  const prompts: PromptRec[] = [];
  const edits: EditRec[] = [];
  const cmds: CmdRec[] = [];
  // A subagent's transcript, and a session run without a terminal, record a Write or Edit as a call and a plain
  // "updated successfully". The edit is then rebuilt from what the call asked for.
  const pending = new Map<string, PendingCall>(state.pending ?? []);

  // The last line in which the agent spoke. It is read only when a short prompt follows it.
  let spoken: Buffer | null = null;
  const takeSaid = (): string | null => {
    let said = state.said ?? null;
    if (spoken !== null) {
      try {
        const message = (JSON.parse(spoken.toString("utf8")) as { message?: { model?: unknown; content?: unknown } })
          .message;
        const text = messageText(message?.content);
        said = text === null ? said : lastQuestion(text);
      } catch {
        // A line that cannot be read says nothing.
      }
    }
    spoken = null;
    state.said = undefined;
    return said;
  };

  const fromCall = (
    call: PendingCall,
    base: Omit<EditRec, "kind" | "tool" | "added" | "removed" | "hunks" | "content" | "path">,
    said: string,
  ): void => {
    const input = call.input;
    if (typeof input.file_path !== "string") return;
    const path = input.file_path;
    if (call.name === "Write") {
      const content = typeof input.content === "string" ? input.content : "";
      // "File created successfully" for a new file. Anything else replaced a file that was there.
      const kind = /\bcreated\b/i.test(said) ? "create" : "update";
      edits.push({ ...base, path, kind, tool: "Write", added: countLines(content), removed: 0, hunks: null, content });
      return;
    }
    const changes = call.name === "MultiEdit" && Array.isArray(input.edits) ? (input.edits as unknown[]) : [input];
    const hunks: Hunk[] = [];
    let added = 0;
    let removed = 0;
    for (const change of changes) {
      const c = change as { old_string?: unknown; new_string?: unknown; replace_all?: unknown };
      if (typeof c.old_string !== "string" || typeof c.new_string !== "string") continue;
      // A hunk that adds nothing has no line to find in the file, and no known place to put its lines back.
      const made = makeHunks(splitLines(c.old_string), splitLines(c.new_string)).filter((h) =>
        h.lines.some((l) => l[0] === "+"),
      );
      for (const h of made) {
        for (const l of h.lines) {
          if (l[0] === "+") added++;
          else if (l[0] === "-") removed++;
        }
      }
      for (let n = c.replace_all === true ? REPLACE_ALL_PLACES : 1; n > 0; n--) hunks.push(...made);
    }
    if (hunks.length === 0) return;
    edits.push({ ...base, path, kind: "update", tool: call.name, added, removed, hunks, content: null, loose: true });
  };

  const awaited = (line: Buffer): boolean => {
    if (pending.size === 0 || line.indexOf(N_TOOL_RESULT) === -1) return false;
    for (const id of pending.keys()) if (line.indexOf(id) !== -1) return true;
    return false;
  };

  const touch = (o: Record<string, unknown>): SessionRec | null => {
    const id = o.sessionId;
    if (typeof id !== "string") return null;
    const ts = typeof o.timestamp === "string" ? Date.parse(o.timestamp) : NaN;
    let s = sessions.get(id);
    if (!s) {
      s = { id, agent: "claude", cwd: null, branch: null, title: null, model: null, firstTs: 0, lastTs: 0 };
      sessions.set(id, s);
    }
    if (!Number.isNaN(ts)) {
      if (s.firstTs === 0 || ts < s.firstTs) s.firstTs = ts;
      if (ts > s.lastTs) s.lastTs = ts;
    }
    if (sub === null) {
      if (s.cwd === null && typeof o.cwd === "string") s.cwd = o.cwd;
      if (typeof o.gitBranch === "string" && o.gitBranch !== "") s.branch = o.gitBranch;
    }
    state.sessionId = id;
    return s;
  };

  /**
   * Reads the model and the time of an assistant line that is not worth parsing.
   * Such a line starts with its model, and ends with its time. Without this, an edit that no Bash call came before
   * would have no model, and a session that ended in plain text would seem to end early.
   */
  const noteAssistant = (line: Buffer): void => {
    const at = line.subarray(0, 1200).indexOf(N_MODEL);
    if (at < 0) return;
    const start = at + N_MODEL.length;
    const end = line.indexOf(34, start);
    if (end < 0 || end - start > 80) return;
    const model = line.toString("utf8", start, end);
    if (model === "<synthetic>") return;
    state.model = model;
    if (state.sessionId === null) return;
    let s = sessions.get(state.sessionId);
    if (!s) {
      // A resumed scan has read no line of this session yet, and knows its id from the last run.
      s = {
        id: state.sessionId,
        agent: "claude",
        cwd: null,
        branch: null,
        title: null,
        model: null,
        firstTs: 0,
        lastTs: 0,
      };
      sessions.set(s.id, s);
    }
    if (sub === null) s.model = model;
    const tail = line.subarray(Math.max(0, line.length - 1200));
    const stamp = tail.lastIndexOf(N_TIME);
    if (stamp < 0) return;
    const from = stamp + N_TIME.length;
    const to = tail.indexOf(34, from);
    if (to < 0 || to - from > 40) return;
    const ts = Date.parse(tail.toString("utf8", from, to));
    if (!Number.isNaN(ts) && ts > s.lastTs) s.lastTs = ts;
  };

  const onLine = (line: Buffer): void => {
    if (sub === null && line.indexOf(N_TEXT) !== -1) {
      const at = line.subarray(0, 1200).indexOf(N_MODEL);
      // The harness speaks as a model of its own, for example when a request failed. The question before it still stands.
      const agent = at !== -1 && line.indexOf(N_HARNESS, at) !== at + N_MODEL.length;
      // The buffer is used again for the next lines, so the line is copied.
      if (agent) spoken = Buffer.from(line);
    }
    const wanted =
      line.indexOf(N_PATCH) !== -1 ||
      line.indexOf(N_BASH) !== -1 ||
      (line.indexOf(N_USER) !== -1 && line.indexOf(N_RESULT) === -1) ||
      line.subarray(0, 48).indexOf(N_TITLE) !== -1 ||
      N_CALLS.some((needle) => line.indexOf(needle) !== -1) ||
      awaited(line);
    if (!wanted) {
      noteAssistant(line);
      return;
    }
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line.toString("utf8")) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = o.type;

    if (typeof type === "string" && type.endsWith("-title")) {
      const title = o.customTitle ?? o.aiTitle ?? o.title;
      if (typeof o.sessionId === "string" && typeof title === "string" && sub === null) {
        const s = touch(o);
        if (s) s.title = title;
      }
      return;
    }

    // A forked session copies its parent's lines. The parent already owns those edits and commands.
    const copied = o.forkedFrom !== null && o.forkedFrom !== undefined;

    if (type === "assistant") {
      const message = o.message as { model?: unknown; content?: unknown } | undefined;
      const s = touch(o);
      if (message && typeof message.model === "string" && message.model !== "<synthetic>") {
        state.model = message.model;
        if (s && sub === null) s.model = message.model;
      }
      if (copied || !message || !Array.isArray(message.content) || !s) return;
      const ts = Date.parse(String(o.timestamp));
      // A record without a time cannot be placed. One such record must not stop the index.
      if (Number.isNaN(ts)) return;
      for (const block of message.content as Array<Record<string, unknown>>) {
        if (block?.type !== "tool_use") continue;
        if (
          (block.name === "Write" || block.name === "Edit" || block.name === "MultiEdit") &&
          typeof block.id === "string" &&
          block.input &&
          typeof block.input === "object"
        ) {
          if (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value!);
          pending.set(block.id, { name: block.name, input: block.input as Record<string, unknown> });
          continue;
        }
        if (block.name !== "Bash") continue;
        const command = (block.input as { command?: unknown } | undefined)?.command;
        if (typeof command !== "string") continue;
        cmds.push({
          sessionId: s.id,
          ts,
          cwd: typeof o.cwd === "string" ? o.cwd : "",
          command: clipCommand(command),
          promptSeq: state.promptSeq,
          model: state.model,
        });
      }
      return;
    }

    if (type !== "user") return;
    const s = touch(o);
    if (!s) return;
    const ts = Date.parse(String(o.timestamp));
    if (Number.isNaN(ts)) return;
    const result = o.toolUseResult;

    const blocks = (o.message as { content?: unknown } | undefined)?.content;
    if (pending.size > 0 && Array.isArray(blocks)) {
      // A result that carries a patch is read below, with its line numbers. Only a plain result is rebuilt from the call.
      const patched =
        typeof result === "object" &&
        result !== null &&
        Array.isArray((result as { structuredPatch?: unknown }).structuredPatch);
      for (const block of blocks as Array<Record<string, unknown>>) {
        if (block?.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
        const call = pending.get(block.tool_use_id);
        if (!call) continue;
        pending.delete(block.tool_use_id);
        if (patched || copied || block.is_error === true) continue;
        const said = typeof block.content === "string" ? block.content : (messageText(block.content) ?? "");
        fromCall(call, { sessionId: s.id, sub, ts, promptSeq: state.promptSeq, model: state.model }, said);
      }
    }

    if (result === undefined || result === null) {
      if (o.isMeta === true) return;
      const origin = o.origin as { kind?: unknown } | null | undefined;
      if (origin && typeof origin.kind === "string" && origin.kind !== "human") return;
      const raw = messageText((o.message as { content?: unknown } | undefined)?.content);
      const text = raw === null ? null : cleanPrompt(raw);
      if (text === null) return;
      state.promptSeq += 1;
      const said = takeSaid();
      prompts.push({
        seq: state.promptSeq,
        sessionId: s.id,
        ts,
        text,
        said: text.length <= SHORT_PROMPT ? said : null,
        sub,
      });
      return;
    }

    if (copied || typeof result !== "object") return;
    const r = result as Record<string, unknown>;
    if (typeof r.filePath !== "string" || !Array.isArray(r.structuredPatch)) return;
    const base = {
      sessionId: s.id,
      sub,
      ts,
      path: r.filePath,
      promptSeq: state.promptSeq,
      model: state.model,
    };
    if (r.type === "create") {
      const content = typeof r.content === "string" ? r.content : "";
      edits.push({
        ...base,
        kind: "create",
        tool: "Write",
        added: countLines(content),
        removed: 0,
        hunks: null,
        content,
      });
      return;
    }
    const hunks: Hunk[] = [];
    let added = 0;
    let removed = 0;
    for (const h of r.structuredPatch as Array<Record<string, unknown>>) {
      if (!h || !Array.isArray(h.lines)) continue;
      const lines = (h.lines as unknown[])
        .filter((l): l is string => typeof l === "string" && !l.startsWith("\\"))
        .map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
      for (const l of lines) {
        if (l.startsWith("+")) added++;
        else if (l.startsWith("-")) removed++;
      }
      hunks.push({ oldStart: Number(h.oldStart) || 1, newStart: Number(h.newStart) || 1, lines });
    }
    if (hunks.length === 0) return;
    const tool = "oldString" in r ? "Edit" : r.type === "update" ? "Write" : "Edit";
    edits.push({ ...base, kind: "update", tool, added, removed, hunks, content: null });
  };

  const end = readLines(path, offset, onLine);
  state.said = takeSaid() ?? undefined;
  // A call may still be waiting for its result when the scan stops. A very large one is not worth carrying over.
  const waiting = [...pending];
  state.pending = waiting.length > 0 && JSON.stringify(waiting).length < 200_000 ? waiting : undefined;
  return { offset: end, state, sessions: [...sessions.values()], prompts, edits, cmds };
}
