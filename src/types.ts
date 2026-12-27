export type Agent = "claude" | "codex";

/** One hunk of a unified diff. Each line keeps its prefix: " ", "+" or "-". */
export interface Hunk {
  oldStart: number;
  newStart: number;
  lines: string[];
}

export type EditKind = "create" | "update" | "delete";

export interface EditRec {
  sessionId: string;
  /** Subagent type when a subagent made the edit, else null. */
  sub: string | null;
  ts: number;
  path: string;
  kind: EditKind;
  tool: string;
  /** Sequence number of the prompt that was current when the edit ran. 0 means none. */
  promptSeq: number;
  model: string | null;
  added: number;
  removed: number;
  hunks: Hunk[] | null;
  content: string | null;
  /**
   * The hunks were built from the strings of an Edit call, because the transcript has no patch for it.
   * Their line numbers mean nothing, and their first and last lines may be parts of lines.
   */
  loose?: boolean;
}

/** A Write or Edit call that has not had its result yet. */
export interface PendingCall {
  name: string;
  input: Record<string, unknown>;
}

export interface PromptRec {
  seq: number;
  sessionId: string;
  ts: number;
  text: string;
  /** What the agent had asked before a short prompt, or its first sentence. Null for a long one, or when it had said nothing. */
  said: string | null;
  /** Subagent type when the text is a brief that the session gave to a subagent, else null. */
  sub: string | null;
}

export interface CmdRec {
  sessionId: string;
  ts: number;
  cwd: string;
  command: string;
  /** Sequence number of the prompt that was current when the command ran. 0 means none. */
  promptSeq: number;
  model: string | null;
}

/** A command line is kept whole up to this length when it can write files, because its text may be the edit. */
export const MAX_WRITER_COMMAND = 96_000;
/** Any other command line is kept up to this length. */
export const MAX_COMMAND = 1000;

export interface SessionRec {
  id: string;
  agent: Agent;
  cwd: string | null;
  branch: string | null;
  title: string | null;
  model: string | null;
  firstTs: number;
  lastTs: number;
}

/** What a scanner must remember to resume a transcript from a byte offset. */
export interface ScanState {
  promptSeq: number;
  model: string | null;
  sessionId: string | null;
  cwd: string | null;
  /** Calls whose result had not been written when the scan stopped. */
  pending?: Array<[string, PendingCall]>;
  /** What the agent had asked last, when no prompt has followed yet. */
  said?: string;
}

export interface ScanResult {
  offset: number;
  state: ScanState;
  sessions: SessionRec[];
  prompts: PromptRec[];
  edits: EditRec[];
  cmds: CmdRec[];
}

export const emptyState = (): ScanState => ({ promptSeq: 0, model: null, sessionId: null, cwd: null });
