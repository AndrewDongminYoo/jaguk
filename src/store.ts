import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { basename, dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { StatementSync } from "node:sqlite";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { mutatorKind } from "./suspects.ts";
import type { Agent, EditKind, Hunk, ScanResult, ScanState } from "./types.ts";

const SCHEMA_VERSION = 10;

const SCHEMA = `
CREATE TABLE source(
  id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, agent TEXT NOT NULL,
  size INTEGER NOT NULL, mtime INTEGER NOT NULL, offset INTEGER NOT NULL, state TEXT NOT NULL
);
CREATE TABLE session(
  id TEXT PRIMARY KEY, agent TEXT NOT NULL, cwd TEXT, branch TEXT, title TEXT, model TEXT,
  first_ts INTEGER NOT NULL, last_ts INTEGER NOT NULL
);
CREATE TABLE prompt(
  source_id INTEGER NOT NULL, seq INTEGER NOT NULL, session_id TEXT NOT NULL, ts INTEGER NOT NULL, text TEXT NOT NULL,
  sub TEXT, said TEXT,
  PRIMARY KEY(source_id, seq)
) WITHOUT ROWID;
CREATE INDEX prompt_session ON prompt(session_id, ts);
CREATE TABLE edit(
  id INTEGER PRIMARY KEY, source_id INTEGER NOT NULL, session_id TEXT NOT NULL, sub TEXT, ts INTEGER NOT NULL,
  path TEXT NOT NULL, base TEXT NOT NULL, kind TEXT NOT NULL, tool TEXT NOT NULL, prompt_seq INTEGER NOT NULL,
  model TEXT, added INTEGER NOT NULL, removed INTEGER NOT NULL, script INTEGER NOT NULL DEFAULT 0, payload BLOB
);
CREATE INDEX edit_path ON edit(path, ts);
CREATE INDEX edit_base ON edit(base);
CREATE INDEX edit_session ON edit(session_id, ts);
CREATE INDEX edit_ts ON edit(ts);
CREATE INDEX edit_script ON edit(session_id, ts) WHERE script = 1;
CREATE INDEX edit_source ON edit(source_id);
CREATE TABLE cmd(
  id INTEGER PRIMARY KEY, source_id INTEGER NOT NULL, session_id TEXT NOT NULL, ts INTEGER NOT NULL,
  cwd TEXT NOT NULL, command TEXT NOT NULL, kind TEXT, prompt_seq INTEGER NOT NULL DEFAULT 0, model TEXT
);
CREATE INDEX cmd_ts ON cmd(ts);
CREATE INDEX cmd_session ON cmd(session_id, ts);
CREATE INDEX cmd_source ON cmd(source_id);
-- File names that a file-writing command, or a script kept in a temporary directory, mentions.
-- kind 0 points at cmd.id, kind 1 at edit.id.
CREATE TABLE mention(name TEXT NOT NULL, kind INTEGER NOT NULL, ref_id INTEGER NOT NULL, source_id INTEGER NOT NULL);
CREATE INDEX mention_name ON mention(name, kind);
CREATE INDEX mention_source ON mention(source_id);
`;

/** A file under one of these is a scratch file: when a session writes a script there, the script may be the edit. */
const SCRATCH = /^\/(private\/)?(tmp|var\/folders)\/|\/scratchpad\//;

export const isScratch = (path: string): boolean => SCRATCH.test(path);

const NAME = /[A-Za-z0-9_@+\-.]+\.[A-Za-z0-9]{1,10}(?![A-Za-z0-9])/g;

/** The file names a text mentions, at most `limit` of them. */
export function fileNames(text: string, limit: number): Set<string> {
  const names = new Set<string>();
  for (const m of text.matchAll(NAME)) {
    const name = m[0].replace(/^\.+/, "");
    // "1.2" is a version, not a file.
    if (name.includes(".") && name.length <= 80 && /[A-Za-z]/.test(name.slice(name.lastIndexOf(".")))) names.add(name);
    if (names.size >= limit) break;
  }
  return names;
}

export interface SourceRow {
  id: number;
  path: string;
  agent: Agent;
  size: number;
  mtime: number;
  offset: number;
  state: ScanState;
}

export interface SessionRow {
  id: string;
  agent: Agent;
  cwd: string | null;
  branch: string | null;
  title: string | null;
  model: string | null;
  firstTs: number;
  lastTs: number;
}

/** An edit without its payload. */
export interface EditMeta {
  id: number;
  sourceId: number;
  sessionId: string;
  sub: string | null;
  ts: number;
  path: string;
  kind: EditKind;
  tool: string;
  promptSeq: number;
  model: string | null;
  added: number;
  removed: number;
}

export interface EditRow extends EditMeta {
  hunks: Hunk[] | null;
  content: string | null;
  /** The hunks come from the strings of an Edit call: no line numbers, and maybe parts of lines. */
  loose: boolean;
}

export interface CmdRow {
  id: number;
  sourceId: number;
  sessionId: string;
  ts: number;
  cwd: string;
  command: string;
  /** How the command can write files, or null when it only reads. */
  kind: string | null;
  promptSeq: number;
  model: string | null;
}

const CMD_COLUMNS =
  "cmd.id AS id, cmd.source_id AS sourceId, cmd.session_id AS sessionId, cmd.ts AS ts, cwd, command, cmd.kind AS kind, prompt_seq AS promptSeq, model";

export interface PromptRow {
  sourceId: number;
  seq: number;
  sessionId: string;
  ts: number;
  text: string;
  /** What the agent had asked before a short prompt, else null. */
  said: string | null;
  /** Subagent type when the text is a brief given to a subagent, else null. */
  sub: string | null;
}

const PROMPT_COLUMNS = "source_id AS sourceId, seq, session_id AS sessionId, ts, text, said, sub";

const EDIT_COLUMNS =
  "id, source_id AS sourceId, session_id AS sessionId, sub, ts, path, kind, tool, prompt_seq AS promptSeq, model, added, removed";

function encode(hunks: Hunk[] | null, content: string | null, loose: boolean): Uint8Array | null {
  if (hunks === null && content === null) return null;
  const value = hunks !== null ? (loose ? { h: hunks, l: 1 } : { h: hunks }) : { c: content };
  return deflateRawSync(Buffer.from(JSON.stringify(value)), { level: 4 });
}

function decode(payload: Uint8Array | null): { hunks: Hunk[] | null; content: string | null; loose: boolean } {
  if (payload === null) return { hunks: null, content: null, loose: false };
  const o = JSON.parse(inflateRawSync(payload).toString("utf8")) as { h?: Hunk[]; c?: string; l?: number };
  return { hunks: o.h ?? null, content: o.c ?? null, loose: o.l === 1 };
}

type Row = Record<string, unknown>;

function setMode(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch {
    // The file does not exist yet, or the file system has no modes. Neither is a reason to stop.
  }
}

/** The index was made by a later version of `jaguk`. */
export class NewerIndexError extends Error {
  constructor(file: string) {
    super(`${file} was made by a newer version of jaguk. Update jaguk to read it.`);
  }
}

export class Store {
  readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  /** Goes up with every write, so that something worked out from the index knows when it is out of date. */
  generation = 0;

  constructor(file: string) {
    // The index holds prompts and code. Its directory and the file are made private before SQLite opens the file,
    // so that the journal files it creates next to it are private too.
    if (file !== ":memory:") {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      closeSync(openSync(file, "a", 0o600));
      for (const path of [dirname(file), file]) setMode(path, path === file ? 0o600 : 0o700);
    }
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA busy_timeout = 8000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    const stored = (): number =>
      (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (stored() !== SCHEMA_VERSION) {
      // Another process may do this step while this one waits for the lock, so the version is read again inside it.
      this.db.exec("BEGIN IMMEDIATE");
      const version = stored();
      if (version > SCHEMA_VERSION) {
        this.db.exec("ROLLBACK");
        this.db.close();
        // A rebuild would lose the sessions whose transcripts are gone, so an older program leaves the index alone.
        throw new NewerIndexError(file);
      }
      if (version === 8 || version === 9) {
        // The records stay: the index remembers sessions whose transcripts are gone, and a rebuild would lose them.
        // Version 9 reads a command line in another way, so what is worked out from a stored command changes.
        if (version === 8) this.readCommandsAgain();
        // Version 10 keeps what the agent had asked before a short prompt.
        this.db.exec("ALTER TABLE prompt ADD COLUMN said TEXT");
        // What an earlier version cut short or did not keep is in the transcript. One that is still there is read
        // again from its start at the next update, and replaces its records. One that is gone keeps them.
        this.db.prepare("UPDATE source SET mtime = -1, offset = ?").run(Number.MAX_SAFE_INTEGER);
      } else if (version !== SCHEMA_VERSION) {
        for (const t of ["source", "session", "prompt", "edit", "cmd", "mention"])
          this.db.exec(`DROP TABLE IF EXISTS ${t}`);
        this.db.exec(SCHEMA);
      }
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      this.db.exec("COMMIT");
    }
    // A transcript that is read again has its old records removed first, by their source. An index that an earlier
    // version made has no way to find them but to read every record, so the two indexes are added where they are missing.
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS edit_source ON edit(source_id); CREATE INDEX IF NOT EXISTS cmd_source ON cmd(source_id);",
    );
    if (file !== ":memory:") for (const suffix of ["-wal", "-shm"]) setMode(file + suffix, 0o600);
  }

  close(): void {
    this.db.close();
  }

  /** Works out again what kind of command each stored command line is, and which files a command that writes names. */
  private readCommandsAgain(): void {
    const update = this.db.prepare("UPDATE cmd SET kind = ? WHERE id = ?");
    const forget = this.db.prepare("DELETE FROM mention WHERE kind = 0 AND ref_id = ?");
    const mention = this.db.prepare("INSERT INTO mention(name, kind, ref_id, source_id) VALUES(?, 0, ?, ?)");
    const rows = this.db.prepare("SELECT id, source_id, command, kind FROM cmd").iterate() as Iterable<{
      id: number;
      source_id: number;
      command: string;
      kind: string | null;
    }>;
    const changed: Array<{ id: number; source: number; command: string; was: string | null; kind: string | null }> = [];
    for (const row of rows) {
      let kind: string | null = null;
      try {
        kind = mutatorKind(row.command);
      } catch {
        // A command line that cannot be read counts as one that only reads.
      }
      if (kind !== row.kind)
        changed.push({ id: row.id, source: row.source_id, command: row.command, was: row.kind, kind });
    }
    for (const c of changed) {
      update.run(c.kind, c.id);
      if (c.kind === null) forget.run(c.id);
      else if (c.was === null) for (const name of fileNames(c.command, 60)) mention.run(name, c.id, c.source);
    }
  }

  private q(sql: string): StatementSync {
    let s = this.statements.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.statements.set(sql, s);
    }
    return s;
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  sources(): Map<string, SourceRow> {
    const out = new Map<string, SourceRow>();
    for (const r of this.q("SELECT id, path, agent, size, mtime, offset, state FROM source").all() as Row[]) {
      out.set(r.path as string, { ...(r as unknown as SourceRow), state: JSON.parse(r.state as string) as ScanState });
    }
    return out;
  }

  /** Drops everything that came from one transcript, so that it can be read again from the start. */
  forget(sourceId: number): void {
    for (const t of ["prompt", "edit", "cmd", "mention"]) this.q(`DELETE FROM ${t} WHERE source_id = ?`).run(sourceId);
  }

  /** Stores the records of one scan. Call inside a transaction. */
  apply(
    path: string,
    agent: Agent,
    size: number,
    mtime: number,
    result: ScanResult,
    existing: SourceRow | undefined,
  ): void {
    this.generation += 1;
    const state = JSON.stringify(result.state);
    let sourceId: number;
    if (existing) {
      sourceId = existing.id;
      this.q("UPDATE source SET size = ?, mtime = ?, offset = ?, state = ? WHERE id = ?").run(
        size,
        mtime,
        result.offset,
        state,
        sourceId,
      );
    } else {
      const info = this.q("INSERT INTO source(path, agent, size, mtime, offset, state) VALUES(?, ?, ?, ?, ?, ?)").run(
        path,
        agent,
        size,
        mtime,
        result.offset,
        state,
      );
      sourceId = Number(info.lastInsertRowid);
    }
    const upsert = this.q(`
      INSERT INTO session(id, agent, cwd, branch, title, model, first_ts, last_ts) VALUES(?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        cwd = COALESCE(session.cwd, excluded.cwd),
        branch = COALESCE(excluded.branch, session.branch),
        title = COALESCE(excluded.title, session.title),
        model = COALESCE(excluded.model, session.model),
        first_ts = CASE WHEN session.first_ts = 0 OR (excluded.first_ts > 0 AND excluded.first_ts < session.first_ts)
                        THEN excluded.first_ts ELSE session.first_ts END,
        last_ts = MAX(session.last_ts, excluded.last_ts)`);
    for (const s of result.sessions) upsert.run(s.id, s.agent, s.cwd, s.branch, s.title, s.model, s.firstTs, s.lastTs);
    const prompt = this.q(
      "INSERT OR REPLACE INTO prompt(source_id, seq, session_id, ts, text, said, sub) VALUES(?, ?, ?, ?, ?, ?, ?)",
    );
    for (const p of result.prompts) prompt.run(sourceId, p.seq, p.sessionId, p.ts, p.text, p.said, p.sub);
    const mention = this.q("INSERT INTO mention(name, kind, ref_id, source_id) VALUES(?, ?, ?, ?)");
    const edit = this.q(`
      INSERT INTO edit(source_id, session_id, sub, ts, path, base, kind, tool, prompt_seq, model, added, removed, script, payload)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const e of result.edits) {
      const script = isScratch(e.path);
      const info = edit.run(
        sourceId,
        e.sessionId,
        e.sub,
        e.ts,
        e.path,
        basename(e.path),
        e.kind,
        e.tool,
        e.promptSeq,
        e.model,
        e.added,
        e.removed,
        script ? 1 : 0,
        encode(e.hunks, e.content, e.loose === true),
      );
      if (script) {
        const text = e.content ?? (e.hunks ?? []).map((h) => h.lines.join("\n")).join("\n");
        for (const name of fileNames(text, 200)) mention.run(name, 1, info.lastInsertRowid, sourceId);
      }
    }
    const cmd = this.q(
      "INSERT INTO cmd(source_id, session_id, ts, cwd, command, kind, prompt_seq, model) VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const c of result.cmds) {
      let kind: string | null = null;
      try {
        kind = mutatorKind(c.command);
      } catch {
        // A command line that cannot be read counts as one that only reads.
      }
      const info = cmd.run(sourceId, c.sessionId, c.ts, c.cwd, c.command, kind, c.promptSeq, c.model);
      if (kind !== null)
        for (const name of fileNames(c.command, 60)) mention.run(name, 0, info.lastInsertRowid, sourceId);
    }
  }

  private hydrate(rows: Row[]): EditRow[] {
    return rows.map((r) => {
      const { payload, ...meta } = r;
      return { ...(meta as unknown as EditMeta), ...decode(payload as Uint8Array | null) };
    });
  }

  /** Every edit of one absolute path, oldest first. */
  editsForPath(path: string): EditRow[] {
    return this.hydrate(
      this.q(`SELECT ${EDIT_COLUMNS}, payload FROM edit WHERE path = ? ORDER BY ts, id`).all(path) as Row[],
    );
  }

  /** Edits of files with the same name at other paths. The caller decides which of them are the same file. */
  metasByBase(base: string, notPath: string): EditMeta[] {
    return this.q(`SELECT ${EDIT_COLUMNS} FROM edit WHERE base = ? AND path <> ? ORDER BY ts, id`).all(
      base,
      notPath,
    ) as unknown as EditMeta[];
  }

  /** Loads the payloads of edits that were read without them. */
  withPayloads(metas: EditMeta[]): EditRow[] {
    const get = this.q("SELECT payload FROM edit WHERE id = ?");
    return metas.map((m) => ({
      ...m,
      ...decode((get.get(m.id) as { payload: Uint8Array | null } | undefined)?.payload ?? null),
    }));
  }

  source(path: string): SourceRow | undefined {
    const r = this.q("SELECT id, path, agent, size, mtime, offset, state FROM source WHERE path = ?").get(path) as
      Row | undefined;
    return r ? { ...(r as unknown as SourceRow), state: JSON.parse(r.state as string) as ScanState } : undefined;
  }

  metasForPath(path: string): EditMeta[] {
    return this.q(`SELECT ${EDIT_COLUMNS} FROM edit WHERE path = ? ORDER BY ts, id`).all(path) as unknown as EditMeta[];
  }

  /** Edits under a directory since `since`, without payloads, oldest first. */
  metasUnder(root: string, since = 0): EditMeta[] {
    const lo = root.endsWith("/") ? root : `${root}/`;
    const hi = `${lo.slice(0, -1)}0`;
    return this.q(`SELECT ${EDIT_COLUMNS} FROM edit WHERE path >= ? AND path < ? AND ts >= ? ORDER BY ts, id`).all(
      lo,
      hi,
      since,
    ) as unknown as EditMeta[];
  }

  metasForSession(sessionId: string): EditMeta[] {
    return this.q(`SELECT ${EDIT_COLUMNS} FROM edit WHERE session_id = ? ORDER BY ts, id`).all(
      sessionId,
    ) as unknown as EditMeta[];
  }

  metasSince(since: number): EditMeta[] {
    return this.q(`SELECT ${EDIT_COLUMNS} FROM edit WHERE ts >= ? ORDER BY ts, id`).all(since) as unknown as EditMeta[];
  }

  session(id: string): SessionRow | undefined {
    return this.q(
      "SELECT id, agent, cwd, branch, title, model, first_ts AS firstTs, last_ts AS lastTs FROM session WHERE id = ?",
    ).get(id) as unknown as SessionRow | undefined;
  }

  sessionsByPrefix(prefix: string): SessionRow[] {
    return this.q(
      "SELECT id, agent, cwd, branch, title, model, first_ts AS firstTs, last_ts AS lastTs FROM session WHERE id LIKE ? ORDER BY last_ts DESC LIMIT 20",
    ).all(`${prefix.replace(/[%_]/g, "")}%`) as unknown as SessionRow[];
  }

  prompt(sourceId: number, seq: number): PromptRow | undefined {
    if (seq <= 0) return undefined;
    return this.q(`SELECT ${PROMPT_COLUMNS} FROM prompt WHERE source_id = ? AND seq = ?`).get(
      sourceId,
      seq,
    ) as unknown as PromptRow | undefined;
  }

  promptsForSession(sessionId: string): PromptRow[] {
    return this.q(`SELECT ${PROMPT_COLUMNS} FROM prompt WHERE session_id = ? ORDER BY ts, seq`).all(
      sessionId,
    ) as unknown as PromptRow[];
  }

  lastPrompt(sessionId: string): PromptRow | undefined {
    return this.q(
      `SELECT ${PROMPT_COLUMNS} FROM prompt WHERE session_id = ? AND sub IS NULL ORDER BY ts DESC, seq DESC LIMIT 1`,
    ).get(sessionId) as unknown as PromptRow | undefined;
  }

  /** What the person had last asked the session for at a given time. A brief to a subagent does not count. */
  askedBefore(sessionId: string, ts: number): PromptRow | undefined {
    return this.q(
      `SELECT ${PROMPT_COLUMNS} FROM prompt WHERE session_id = ? AND sub IS NULL AND ts <= ? ORDER BY ts DESC, seq DESC LIMIT 1`,
    ).get(sessionId, ts) as unknown as PromptRow | undefined;
  }

  firstPrompt(sessionId: string): PromptRow | undefined {
    return this.q(
      `SELECT ${PROMPT_COLUMNS} FROM prompt WHERE session_id = ? AND sub IS NULL ORDER BY ts, seq LIMIT 1`,
    ).get(sessionId) as unknown as PromptRow | undefined;
  }

  /** Whether any file-writing command or scratch script mentions a file of this name. */
  mentioned(name: string): boolean {
    return this.q("SELECT 1 AS found FROM mention WHERE name = ? LIMIT 1").get(name) !== undefined;
  }

  /** Every command that made a git worktree. */
  worktreeCommands(): Array<{ cwd: string; command: string }> {
    return this.q("SELECT cwd, command FROM cmd WHERE command LIKE '%worktree add%'").all() as unknown as Array<{
      cwd: string;
      command: string;
    }>;
  }

  /** The commands of one session that can write files, oldest first. */
  writersOfSession(sessionId: string): CmdRow[] {
    return this.q(`SELECT ${CMD_COLUMNS} FROM cmd WHERE session_id = ? AND kind IS NOT NULL ORDER BY ts, id`).all(
      sessionId,
    ) as unknown as CmdRow[];
  }

  cmdsBetween(from: number, to: number): CmdRow[] {
    return this.q(`SELECT ${CMD_COLUMNS} FROM cmd WHERE ts >= ? AND ts <= ? ORDER BY ts`).all(
      from,
      to,
    ) as unknown as CmdRow[];
  }

  /** File-writing commands that mention a file name, newest first. */
  writersMentioning(name: string, until: number, limit = 300): CmdRow[] {
    return this.q(
      `SELECT ${CMD_COLUMNS} FROM mention JOIN cmd ON cmd.id = mention.ref_id
       WHERE mention.name = ? AND mention.kind = 0 AND cmd.ts <= ? ORDER BY cmd.ts DESC LIMIT ?`,
    ).all(name, until, limit) as unknown as CmdRow[];
  }

  /** Scratch scripts that mention a file name: every recorded edit of each such script, newest first. */
  scriptsMentioning(name: string, until: number): EditRow[] {
    return this.hydrate(
      this.q(
        `SELECT ${EDIT_COLUMNS}, payload FROM edit
         WHERE script = 1 AND ts <= ? AND path IN (
           SELECT DISTINCT e.path FROM mention m JOIN edit e ON e.id = m.ref_id WHERE m.name = ? AND m.kind = 1
         ) ORDER BY ts DESC LIMIT 400`,
      ).all(until, name) as Row[],
    );
  }

  /** The scratch files one session wrote, without payloads, oldest first. */
  scriptsOfSession(sessionId: string): EditMeta[] {
    return this.q(`SELECT ${EDIT_COLUMNS} FROM edit WHERE session_id = ? AND script = 1 ORDER BY ts, id`).all(
      sessionId,
    ) as unknown as EditMeta[];
  }

  /** Times of the oldest and the newest edit on record, or zeros when there is none. */
  span(): { first: number; last: number } {
    const r = this.q("SELECT MIN(ts) AS first, MAX(ts) AS last FROM edit").get() as {
      first: number | null;
      last: number | null;
    };
    return { first: r.first ?? 0, last: r.last ?? 0 };
  }

  counts(): { sources: number; sessions: number; prompts: number; edits: number; cmds: number; files: number } {
    const n = (sql: string): number => Number((this.q(sql).get() as { n: number }).n);
    return {
      sources: n("SELECT COUNT(*) AS n FROM source"),
      sessions: n("SELECT COUNT(*) AS n FROM session"),
      prompts: n("SELECT COUNT(*) AS n FROM prompt"),
      edits: n("SELECT COUNT(*) AS n FROM edit"),
      cmds: n("SELECT COUNT(*) AS n FROM cmd"),
      files: n("SELECT COUNT(DISTINCT path) AS n FROM edit"),
    };
  }
}
