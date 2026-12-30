import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  authorizeForget,
  authorizeWrite,
  normalizeTags,
  resolveConsolidationTarget,
  validateEpisodeSummary,
  validateMemoryContent,
  visibleIn,
} from "./rules";
import type {
  ConsolidationApplyResult,
  ConsolidationOperation,
  MemoryActor,
  MemoryChannel,
  MemoryDreamRun,
  MemoryDreamRunStatus,
  MemoryEpisode,
  MemoryFact,
  MemoryScope,
  MemorySubject,
  MemoryTarget,
  MemoryTrust,
  MemoryTurn,
  MemoryTurnKind,
  MemoryTurnMention,
  MemoryView,
  PendingTurnSession,
} from "./types";

interface FactRow {
  id: string;
  subject_kind: string;
  subject_channel: string | null;
  subject_user_id: string | null;
  subject_session_id: string | null;
  scope_kind: string;
  scope_channel: string | null;
  scope_user_id: string | null;
  scope_session_id: string | null;
  content: string;
  tags_json: string;
  tags_text: string;
  source_via: string;
  source_session_id: string;
  source_speaker_id: string | null;
  trust: string;
  created_at: number;
  last_used_at: number | null;
  use_count: number;
  revoked_at: number | null;
  superseded_by: string | null;
}

interface TurnRow {
  id: number;
  session_id: string;
  channel: string;
  is_group: number;
  kind: string;
  speaker_id: string | null;
  speaker_name: string | null;
  mentions_json: string;
  user_text: string;
  bot_reply: string | null;
  created_at: number;
}

interface EpisodeRow {
  id: string;
  session_id: string;
  channel: string;
  is_group: number;
  from_turn_id: number;
  to_turn_id: number;
  summary: string;
  created_at: number;
}

interface DreamRunRow {
  id: string;
  session_id: string;
  status: string;
  from_turn_id: number;
  to_turn_id: number;
  applied_count: number;
  skipped_count: number;
  skipped_reasons_json: string;
  summary: string | null;
  error: string | null;
  started_at: number;
  finished_at: number | null;
}

export interface MemoryStoreOptions {
  /** Path to SQLite database file, or ":memory:" for in-memory testing. */
  dbPath?: string;
}

export interface SaveMemoryInput {
  actor: MemoryActor;
  content: string;
  target?: MemoryTarget;
  tags?: readonly string[];
  via?: "tool" | "admin" | "dream";
}

export interface AppendTurnInput {
  sessionId: string;
  channel: MemoryChannel;
  isGroup: boolean;
  kind?: MemoryTurnKind;
  speakerId?: string;
  speakerName?: string;
  mentions?: readonly MemoryTurnMention[];
  userText: string;
  botReply?: string;
  createdAt?: number;
}

export interface ApplyConsolidationInput {
  sessionId: string;
  channel: MemoryChannel;
  isGroup: boolean;
  turns: readonly MemoryTurn[];
  operations: readonly ConsolidationOperation[];
  summary?: string;
  now?: number;
}

function generateFactId(): string {
  return `mem_${randomBytes(4).toString("hex")}`;
}

function generateEpisodeId(): string {
  return `ep_${randomBytes(4).toString("hex")}`;
}

function generateDreamRunId(): string {
  return `drm_${randomBytes(4).toString("hex")}`;
}

function normalizeTurnMentions(raw?: readonly MemoryTurnMention[]): MemoryTurnMention[] {
  if (!raw || raw.length === 0) return [];
  const seen = new Set<string>();
  const result: MemoryTurnMention[] = [];
  for (const item of raw) {
    if (!item || typeof item.id !== "string") continue;
    const id = item.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = typeof item.name === "string" ? item.name.trim() : "";
    result.push({ id, name: name || id.slice(0, 8) });
  }
  return result;
}

function parseTurnMentions(rawJson?: string | null): MemoryTurnMention[] {
  if (!rawJson) return [];
  try {
    const parsed = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    return normalizeTurnMentions(parsed as MemoryTurnMention[]);
  } catch {
    return [];
  }
}

function rowToTurn(row: TurnRow): MemoryTurn {
  const mentions = parseTurnMentions(row.mentions_json);
  return {
    id: row.id,
    sessionId: row.session_id,
    channel: (row.channel || "other") as MemoryChannel,
    isGroup: row.is_group === 1,
    kind: row.kind === "ambient" ? "ambient" : "chat",
    speakerId: row.speaker_id ?? undefined,
    speakerName: row.speaker_name ?? undefined,
    mentions: mentions.length > 0 ? mentions : undefined,
    userText: row.user_text,
    botReply: row.bot_reply ?? undefined,
    createdAt: row.created_at,
  };
}

function rowToEpisode(row: EpisodeRow): MemoryEpisode {
  return {
    id: row.id,
    sessionId: row.session_id,
    channel: (row.channel || "other") as MemoryChannel,
    isGroup: row.is_group === 1,
    fromTurnId: row.from_turn_id,
    toTurnId: row.to_turn_id,
    summary: row.summary,
    createdAt: row.created_at,
  };
}

function rowToDreamRun(row: DreamRunRow): MemoryDreamRun {
  let skippedReasons: string[] = [];
  try {
    const parsed = JSON.parse(row.skipped_reasons_json);
    if (Array.isArray(parsed)) {
      skippedReasons = parsed.filter((r): r is string => typeof r === "string");
    }
  } catch {
    skippedReasons = [];
  }
  return {
    id: row.id,
    sessionId: row.session_id,
    status: row.status as MemoryDreamRunStatus,
    fromTurnId: row.from_turn_id,
    toTurnId: row.to_turn_id,
    appliedCount: row.applied_count,
    skippedCount: row.skipped_count,
    skippedReasons,
    summary: row.summary ?? undefined,
    error: row.error ?? undefined,
    startedAt: row.started_at,
    finishedAt: row.finished_at ?? undefined,
  };
}

function rowToFact(row: FactRow): MemoryFact {
  let subject: MemorySubject;
  if (row.subject_kind === "bot") {
    subject = { kind: "bot" };
  } else if (row.subject_kind === "member") {
    subject = {
      kind: "member",
      channel: (row.subject_channel ?? "other") as MemoryChannel,
      userId: row.subject_user_id ?? "",
    };
  } else {
    subject = {
      kind: "conversation",
      sessionId: row.subject_session_id ?? "",
    };
  }

  let scope: MemoryScope;
  if (row.scope_kind === "public") {
    scope = { kind: "public" };
  } else if (row.scope_kind === "private") {
    scope = {
      kind: "private",
      channel: (row.scope_channel ?? "other") as MemoryChannel,
      userId: row.scope_user_id ?? "",
    };
  } else {
    scope = {
      kind: "conversation",
      sessionId: row.scope_session_id ?? "",
    };
  }

  let tags: string[] = [];
  try {
    const parsed = JSON.parse(row.tags_json);
    if (Array.isArray(parsed)) {
      tags = parsed.filter((t): t is string => typeof t === "string");
    }
  } catch {
    tags = [];
  }

  return {
    id: row.id,
    subject,
    scope,
    content: row.content,
    tags,
    source: {
      via:
        row.source_via === "admin"
          ? "admin"
          : row.source_via === "dream"
            ? "dream"
            : "tool",
      sessionId: row.source_session_id,
      speakerId: row.source_speaker_id ?? undefined,
    },
    trust: row.trust as MemoryTrust,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at ?? undefined,
    useCount: row.use_count,
    revokedAt: row.revoked_at ?? undefined,
    supersededBy: row.superseded_by ?? undefined,
  };
}

export class MemoryStore {
  private readonly db: Database;

  constructor(options: MemoryStoreOptions = {}) {
    const dbPath = options.dbPath ?? resolve(".memory", "memory.db");
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_facts (
        id TEXT PRIMARY KEY,
        subject_kind TEXT NOT NULL,
        subject_channel TEXT,
        subject_user_id TEXT,
        subject_session_id TEXT,
        scope_kind TEXT NOT NULL,
        scope_channel TEXT,
        scope_user_id TEXT,
        scope_session_id TEXT,
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        tags_text TEXT NOT NULL DEFAULT '',
        source_via TEXT NOT NULL DEFAULT 'tool',
        source_session_id TEXT NOT NULL,
        source_speaker_id TEXT,
        trust TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        use_count INTEGER NOT NULL DEFAULT 0,
        revoked_at INTEGER,
        superseded_by TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_memory_active
        ON memory_facts (revoked_at, superseded_by, created_at DESC);

      CREATE INDEX IF NOT EXISTS idx_memory_scope_session
        ON memory_facts (scope_kind, scope_session_id);

      CREATE INDEX IF NOT EXISTS idx_memory_scope_private
        ON memory_facts (scope_kind, scope_channel, scope_user_id);

      CREATE TABLE IF NOT EXISTS memory_turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        is_group INTEGER NOT NULL,
        kind TEXT NOT NULL DEFAULT 'chat',
        speaker_id TEXT,
        speaker_name TEXT,
        mentions_json TEXT NOT NULL DEFAULT '[]',
        user_text TEXT NOT NULL,
        bot_reply TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_memory_turns_session_id
        ON memory_turns (session_id, id);

      CREATE TABLE IF NOT EXISTS memory_episodes (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        is_group INTEGER NOT NULL,
        from_turn_id INTEGER NOT NULL,
        to_turn_id INTEGER NOT NULL,
        summary TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_memory_episodes_session
        ON memory_episodes (session_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS memory_dream_runs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        status TEXT NOT NULL,
        from_turn_id INTEGER NOT NULL,
        to_turn_id INTEGER NOT NULL,
        applied_count INTEGER NOT NULL DEFAULT 0,
        skipped_count INTEGER NOT NULL DEFAULT 0,
        skipped_reasons_json TEXT NOT NULL DEFAULT '[]',
        summary TEXT,
        error TEXT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_memory_dream_runs_session
        ON memory_dream_runs (session_id, status, started_at DESC);
    `);

    const turnCols = this.db.query("PRAGMA table_info(memory_turns)").all() as Array<{ name: string }>;
    if (!turnCols.some((c) => c.name === "mentions_json")) {
      this.db.exec("ALTER TABLE memory_turns ADD COLUMN mentions_json TEXT NOT NULL DEFAULT '[]';");
    }
  }

  save(input: SaveMemoryInput): { ok: true; fact: MemoryFact } | { ok: false; error: string } {
    const validated = validateMemoryContent(input.content);
    if (!validated.ok) {
      return validated;
    }

    const auth = authorizeWrite(input.actor, input.target);
    if (!auth.ok) {
      return auth;
    }

    const tags = normalizeTags(input.tags);
    const id = generateFactId();
    const now = Date.now();
    const { subject, scope, trust } = auth.value;

    const stmt = this.db.prepare(`
      INSERT INTO memory_facts (
        id,
        subject_kind, subject_channel, subject_user_id, subject_session_id,
        scope_kind, scope_channel, scope_user_id, scope_session_id,
        content, tags_json, tags_text,
        source_via, source_session_id, source_speaker_id,
        trust, created_at, use_count
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, 0
      )
    `);

    stmt.run(
      id,
      subject.kind,
      subject.kind === "member" ? subject.channel : null,
      subject.kind === "member" ? subject.userId : null,
      subject.kind === "conversation" ? subject.sessionId : null,
      scope.kind,
      scope.kind === "private" ? scope.channel : null,
      scope.kind === "private" ? scope.userId : null,
      scope.kind === "conversation" ? scope.sessionId : null,
      validated.content,
      JSON.stringify(tags),
      tags.join(" "),
      input.via ?? "tool",
      input.actor.sessionId,
      input.actor.userId ?? null,
      trust,
      now
    );

    const fact = this.getById(id)!;
    return { ok: true, fact };
  }

  getById(id: string): MemoryFact | undefined {
    const row = this.db.query("SELECT * FROM memory_facts WHERE id = ?").get(id) as FactRow | null;
    return row ? rowToFact(row) : undefined;
  }

  listVisible(view: MemoryView, limit = 15): MemoryFact[] {
    const rows = this.db
      .query(
        `
        SELECT * FROM memory_facts
        WHERE revoked_at IS NULL AND superseded_by IS NULL
        ORDER BY COALESCE(last_used_at, created_at) DESC, created_at DESC
        `
      )
      .all() as FactRow[];

    const result: MemoryFact[] = [];
    for (const row of rows) {
      const fact = rowToFact(row);
      if (visibleIn(fact, view)) {
        result.push(fact);
        if (result.length >= limit) break;
      }
    }
    return result;
  }

  search(view: MemoryView, query: string, limit = 10): MemoryFact[] {
    const tokens = query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);

    if (tokens.length === 0) {
      return this.listVisible(view, limit);
    }

    const whereClauses = tokens.map(() => "(LOWER(content) LIKE ? OR LOWER(tags_text) LIKE ?)");
    const params: string[] = [];
    for (const token of tokens) {
      const pattern = `%${token}%`;
      params.push(pattern, pattern);
    }

    const sql = `
      SELECT * FROM memory_facts
      WHERE revoked_at IS NULL AND superseded_by IS NULL
        AND ${whereClauses.join(" AND ")}
      ORDER BY COALESCE(last_used_at, created_at) DESC, created_at DESC
    `;

    const rows = this.db.query(sql).all(...params) as FactRow[];
    const matched: MemoryFact[] = [];

    for (const row of rows) {
      const fact = rowToFact(row);
      if (visibleIn(fact, view)) {
        matched.push(fact);
        if (matched.length >= limit) break;
      }
    }

    if (matched.length > 0) {
      const now = Date.now();
      const updateStmt = this.db.prepare(
        "UPDATE memory_facts SET use_count = use_count + 1, last_used_at = ? WHERE id = ?"
      );
      for (const fact of matched) {
        updateStmt.run(now, fact.id);
      }
    }

    return matched;
  }

  forget(actor: MemoryActor, id: string): { ok: true } | { ok: false; error: string } {
    const fact = this.getById(id);
    if (!fact || fact.revokedAt !== undefined) {
      return { ok: false, error: `未找到有效记忆：${id}` };
    }
    if (!authorizeForget(actor, fact)) {
      return { ok: false, error: "没有权限遗忘该记忆。" };
    }
    this.db.prepare("UPDATE memory_facts SET revoked_at = ? WHERE id = ?").run(Date.now(), id);
    return { ok: true };
  }

  listAll(filter: {
    q?: string;
    scopeKind?: MemoryScope["kind"];
    includeRevoked?: boolean;
    limit?: number;
  } = {}): MemoryFact[] {
    const clauses: string[] = [];
    const params: string[] = [];

    if (!filter.includeRevoked) {
      clauses.push("revoked_at IS NULL AND superseded_by IS NULL");
    }
    if (filter.scopeKind) {
      clauses.push("scope_kind = ?");
      params.push(filter.scopeKind);
    }
    if (filter.q && filter.q.trim()) {
      const tokens = filter.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
      for (const token of tokens) {
        clauses.push("(LOWER(content) LIKE ? OR LOWER(tags_text) LIKE ? OR LOWER(id) LIKE ?)");
        const pattern = `%${token}%`;
        params.push(pattern, pattern, pattern);
      }
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 100)));
    const rows = this.db
      .query(`SELECT * FROM memory_facts ${where} ORDER BY created_at DESC LIMIT ${limit}`)
      .all(...params) as FactRow[];
    return rows.map(rowToFact);
  }

  revokeById(id: string): boolean {
    const res = this.db
      .prepare("UPDATE memory_facts SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(Date.now(), id);
    return res.changes > 0;
  }

  appendTurn(input: AppendTurnInput): MemoryTurn | undefined {
    const userText = input.userText.trim();
    const botReply = input.botReply?.trim() || undefined;
    if (!userText && !botReply) {
      return undefined;
    }
    const createdAt = input.createdAt ?? Date.now();
    const kind: MemoryTurnKind = input.kind === "ambient" ? "ambient" : "chat";
    const mentions = normalizeTurnMentions(input.mentions);
    const info = this.db
      .prepare(
        `
        INSERT INTO memory_turns (
          session_id, channel, is_group, kind, speaker_id, speaker_name, mentions_json, user_text, bot_reply, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
      )
      .run(
        input.sessionId,
        input.channel,
        input.isGroup ? 1 : 0,
        kind,
        input.speakerId ?? null,
        input.speakerName ?? null,
        JSON.stringify(mentions),
        userText,
        botReply ?? null,
        createdAt
      );
    const id = Number(info.lastInsertRowid);
    return {
      id,
      sessionId: input.sessionId,
      channel: input.channel,
      isGroup: input.isGroup,
      kind,
      speakerId: input.speakerId,
      speakerName: input.speakerName,
      mentions: mentions.length > 0 ? mentions : undefined,
      userText,
      botReply,
      createdAt,
    };
  }

  getSuccessWatermark(sessionId: string): number {
    const row = this.db
      .query(
        "SELECT COALESCE(MAX(to_turn_id), 0) AS watermark FROM memory_dream_runs WHERE session_id = ? AND status = 'succeeded'"
      )
      .get(sessionId) as { watermark: number } | null;
    return row?.watermark ?? 0;
  }

  listTurnsAfter(sessionId: string, afterId: number, limit = 300): MemoryTurn[] {
    const capped = Math.max(1, Math.min(1000, Math.floor(limit)));
    const rows = this.db
      .query("SELECT * FROM memory_turns WHERE session_id = ? AND id > ? ORDER BY id ASC LIMIT ?")
      .all(sessionId, afterId, capped) as TurnRow[];
    return rows.map(rowToTurn);
  }

  listPendingTurnSessions(): PendingTurnSession[] {
    const rows = this.db
      .query(
        `
        WITH watermarks AS (
          SELECT session_id, MAX(to_turn_id) AS watermark
          FROM memory_dream_runs
          WHERE status = 'succeeded'
          GROUP BY session_id
        )
        SELECT
          t.session_id AS session_id,
          t.channel AS channel,
          MAX(t.is_group) AS is_group,
          COALESCE(w.watermark, 0) AS watermark,
          COUNT(*) AS pending_count,
          SUM(LENGTH(t.user_text) + COALESCE(LENGTH(t.bot_reply), 0)) AS pending_chars,
          MAX(t.created_at) AS last_turn_at
        FROM memory_turns t
        LEFT JOIN watermarks w ON w.session_id = t.session_id
        WHERE t.id > COALESCE(w.watermark, 0)
        GROUP BY t.session_id
        ORDER BY last_turn_at ASC
        `
      )
      .all() as Array<{
      session_id: string;
      channel: string;
      is_group: number;
      watermark: number;
      pending_count: number;
      pending_chars: number;
      last_turn_at: number;
    }>;

    return rows.map((row) => ({
      sessionId: row.session_id,
      channel: (row.channel || "other") as MemoryChannel,
      isGroup: row.is_group === 1,
      watermark: row.watermark,
      pendingCount: row.pending_count,
      pendingChars: row.pending_chars,
      lastTurnAt: row.last_turn_at,
    }));
  }

  hasRunningDreamRun(sessionId: string): boolean {
    const row = this.db
      .query("SELECT 1 AS found FROM memory_dream_runs WHERE session_id = ? AND status = 'running' LIMIT 1")
      .get(sessionId) as { found: number } | null;
    return Boolean(row?.found);
  }

  startDreamRun(input: {
    sessionId: string;
    fromTurnId: number;
    toTurnId: number;
    startedAt?: number;
  }): MemoryDreamRun {
    const id = generateDreamRunId();
    const startedAt = input.startedAt ?? Date.now();
    this.db
      .prepare(
        `
        INSERT INTO memory_dream_runs (
          id, session_id, status, from_turn_id, to_turn_id, applied_count, skipped_count, skipped_reasons_json, started_at
        ) VALUES (?, ?, 'running', ?, ?, 0, 0, '[]', ?)
        `
      )
      .run(id, input.sessionId, input.fromTurnId, input.toTurnId, startedAt);
    return {
      id,
      sessionId: input.sessionId,
      status: "running",
      fromTurnId: input.fromTurnId,
      toTurnId: input.toTurnId,
      appliedCount: 0,
      skippedCount: 0,
      skippedReasons: [],
      startedAt,
    };
  }

  finishDreamRun(
    id: string,
    input: {
      appliedCount: number;
      skippedCount: number;
      skippedReasons: readonly string[];
      summary?: string;
      finishedAt?: number;
    }
  ): void {
    const finishedAt = input.finishedAt ?? Date.now();
    this.db
      .prepare(
        `
        UPDATE memory_dream_runs
        SET status = 'succeeded',
            applied_count = ?,
            skipped_count = ?,
            skipped_reasons_json = ?,
            summary = ?,
            error = NULL,
            finished_at = ?
        WHERE id = ?
        `
      )
      .run(
        input.appliedCount,
        input.skippedCount,
        JSON.stringify(input.skippedReasons),
        input.summary?.trim() || null,
        finishedAt,
        id
      );
  }

  failDreamRun(id: string, error: string, finishedAt = Date.now()): void {
    this.db
      .prepare(
        `
        UPDATE memory_dream_runs
        SET status = 'failed',
            error = ?,
            finished_at = ?
        WHERE id = ?
        `
      )
      .run(error.trim().slice(0, 1000), finishedAt, id);
  }

  failStaleRunningRuns(reason: string, finishedAt = Date.now()): number {
    const res = this.db
      .prepare(
        "UPDATE memory_dream_runs SET status = 'failed', error = ?, finished_at = ? WHERE status = 'running'"
      )
      .run(reason, finishedAt);
    return res.changes;
  }

  listDreamRuns(filter: {
    sessionId?: string;
    status?: MemoryDreamRunStatus;
    limit?: number;
  } = {}): MemoryDreamRun[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.sessionId) {
      clauses.push("session_id = ?");
      params.push(filter.sessionId);
    }
    if (filter.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, Math.floor(filter.limit ?? 30)));
    params.push(limit);
    const rows = this.db
      .query(`SELECT * FROM memory_dream_runs ${where} ORDER BY started_at DESC, rowid DESC LIMIT ?`)
      .all(...params) as DreamRunRow[];
    return rows.map(rowToDreamRun);
  }

  getLatestEpisode(sessionId: string): MemoryEpisode | undefined {
    const row = this.db
      .query(
        "SELECT * FROM memory_episodes WHERE session_id = ? ORDER BY to_turn_id DESC, created_at DESC LIMIT 1"
      )
      .get(sessionId) as EpisodeRow | null;
    return row ? rowToEpisode(row) : undefined;
  }

  listEpisodes(filter: { sessionId?: string; limit?: number } = {}): MemoryEpisode[] {
    const limit = Math.max(1, Math.min(200, Math.floor(filter.limit ?? 30)));
    const rows = filter.sessionId
      ? (this.db
          .query(
            "SELECT * FROM memory_episodes WHERE session_id = ? ORDER BY to_turn_id DESC, created_at DESC LIMIT ?"
          )
          .all(filter.sessionId, limit) as EpisodeRow[])
      : (this.db
          .query("SELECT * FROM memory_episodes ORDER BY created_at DESC, to_turn_id DESC LIMIT ?")
          .all(limit) as EpisodeRow[]);
    return rows.map(rowToEpisode);
  }

  applyConsolidation(input: ApplyConsolidationInput): ConsolidationApplyResult {
    const now = input.now ?? Date.now();
    const tx = this.db.transaction((): ConsolidationApplyResult => {
      const turnMap = new Map<number, MemoryTurn>();
      const allowedMemberIds = new Set<string>();
      for (const turn of input.turns) {
        if (turn.sessionId === input.sessionId) {
          turnMap.set(turn.id, turn);
          const speakerId = turn.speakerId?.trim();
          if (speakerId) {
            allowedMemberIds.add(speakerId);
          }
          if (turn.mentions) {
            for (const m of turn.mentions) {
              const mentionId = m.id?.trim();
              if (mentionId) {
                allowedMemberIds.add(mentionId);
              }
            }
          }
        }
      }

      const speakerUserId = input.isGroup
        ? undefined
        : input.turns.find((t) => t.sessionId === input.sessionId && t.speakerId)?.speakerId;
      const view: MemoryView = {
        channel: input.channel,
        sessionId: input.sessionId,
        isGroup: input.isGroup,
        userId: speakerUserId,
      };

      const skippedReasons: string[] = [];
      const createdIds: string[] = [];
      const updatedIds: string[] = [];
      const supersededIds: string[] = [];
      let appliedCount = 0;

      const insertFactStmt = this.db.prepare(`
        INSERT INTO memory_facts (
          id,
          subject_kind, subject_channel, subject_user_id, subject_session_id,
          scope_kind, scope_channel, scope_user_id, scope_session_id,
          content, tags_json, tags_text,
          source_via, source_session_id, source_speaker_id,
          trust, created_at, use_count
        ) VALUES (
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?,
          'dream', ?, ?,
          ?, ?, 0
        )
      `);

      const skip = (idx: number, reason: string) => {
        skippedReasons.push(`#${idx + 1}: ${reason}`);
      };

      for (let i = 0; i < input.operations.length; i++) {
        const op = input.operations[i]!;
        const evidenceTurn = turnMap.get(op.evidenceTurnId);
        if (!evidenceTurn) {
          skip(i, `证据素材 ${op.evidenceTurnId} 不在本次窗口内`);
          continue;
        }
        if (!evidenceTurn.userText.trim()) {
          skip(i, `证据轮次 ${op.evidenceTurnId} 仅有 Bot 回复，不能单独作为事实来源`);
          continue;
        }

        const validated = validateMemoryContent(op.content);
        if (!validated.ok) {
          skip(i, validated.error);
          continue;
        }

        const tags = normalizeTags(op.tags);

        if (op.op === "add") {
          const requestedMemberId = op.about === "member" ? op.memberId?.trim() : undefined;
          if (requestedMemberId && !allowedMemberIds.has(requestedMemberId)) {
            skip(i, `目标成员 ${requestedMemberId} 未在本次对话窗口的发言人或提及成员中出现`);
            continue;
          }
          const targetRes = resolveConsolidationTarget({
            turn: evidenceTurn,
            about: op.about,
            memberId: op.memberId,
          });
          if (!targetRes.ok) {
            skip(i, targetRes.error);
            continue;
          }
          const { subject, scope, trust } = targetRes.value;
          const id = generateFactId();
          insertFactStmt.run(
            id,
            subject.kind,
            subject.kind === "member" ? subject.channel : null,
            subject.kind === "member" ? subject.userId : null,
            subject.kind === "conversation" ? subject.sessionId : null,
            scope.kind,
            scope.kind === "private" ? scope.channel : null,
            scope.kind === "private" ? scope.userId : null,
            scope.kind === "conversation" ? scope.sessionId : null,
            validated.content,
            JSON.stringify(tags),
            tags.join(" "),
            input.sessionId,
            evidenceTurn.speakerId ?? null,
            trust,
            now
          );
          createdIds.push(id);
          appliedCount++;
          continue;
        }

        // update / supersede require an active, visible, non-bot existing fact.
        const factId = op.factId?.trim();
        if (!factId) {
          skip(i, `${op.op} 缺少 factId`);
          continue;
        }
        const existing = this.getById(factId);
        if (!existing || existing.revokedAt !== undefined || existing.supersededBy !== undefined) {
          skip(i, `未找到有效记忆 ${factId}`);
          continue;
        }
        if (existing.subject.kind === "bot" || existing.scope.kind === "public") {
          skip(i, `后台沉淀不允许修改全局记忆 ${factId}`);
          continue;
        }
        if (!visibleIn(existing, view)) {
          skip(i, `记忆 ${factId} 在当前会话不可见`);
          continue;
        }

        if (op.op === "update") {
          if (tags.length > 0) {
            this.db
              .prepare("UPDATE memory_facts SET content = ?, tags_json = ?, tags_text = ? WHERE id = ?")
              .run(validated.content, JSON.stringify(tags), tags.join(" "), existing.id);
          } else {
            this.db
              .prepare("UPDATE memory_facts SET content = ? WHERE id = ?")
              .run(validated.content, existing.id);
          }
          updatedIds.push(existing.id);
          appliedCount++;
          continue;
        }

        // op === "supersede"
        const requestedMemberId = op.about === "member" ? op.memberId?.trim() : undefined;
        const matchesExistingMember =
          existing.subject.kind === "member" && existing.subject.userId === requestedMemberId;
        if (requestedMemberId && !allowedMemberIds.has(requestedMemberId) && !matchesExistingMember) {
          skip(i, `目标成员 ${requestedMemberId} 未在本次对话窗口的发言人或提及成员中出现`);
          continue;
        }
        const targetRes = resolveConsolidationTarget({
          turn: evidenceTurn,
          about: op.about,
          memberId: op.memberId,
        });
        if (!targetRes.ok) {
          skip(i, targetRes.error);
          continue;
        }
        const { subject, scope, trust } = targetRes.value;
        const newId = generateFactId();
        insertFactStmt.run(
          newId,
          subject.kind,
          subject.kind === "member" ? subject.channel : null,
          subject.kind === "member" ? subject.userId : null,
          subject.kind === "conversation" ? subject.sessionId : null,
          scope.kind,
          scope.kind === "private" ? scope.channel : null,
          scope.kind === "private" ? scope.userId : null,
          scope.kind === "conversation" ? scope.sessionId : null,
          validated.content,
          JSON.stringify(tags),
          tags.join(" "),
          input.sessionId,
          evidenceTurn.speakerId ?? null,
          trust,
          now
        );
        this.db
          .prepare("UPDATE memory_facts SET superseded_by = ? WHERE id = ?")
          .run(newId, existing.id);
        createdIds.push(newId);
        supersededIds.push(existing.id);
        appliedCount++;
      }

      let episode: MemoryEpisode | undefined;
      if (input.summary && input.summary.trim()) {
        const validatedSummary = validateEpisodeSummary(input.summary);
        if (validatedSummary.ok && validatedSummary.summary) {
          const validTurns = input.turns.filter((t) => t.sessionId === input.sessionId);
          const fromTurnId = validTurns.length > 0 ? Math.min(...validTurns.map((t) => t.id)) : 0;
          const toTurnId = validTurns.length > 0 ? Math.max(...validTurns.map((t) => t.id)) : 0;
          const epId = generateEpisodeId();
          this.db
            .prepare(
              `
              INSERT INTO memory_episodes (
                id, session_id, channel, is_group, from_turn_id, to_turn_id, summary, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
              `
            )
            .run(
              epId,
              input.sessionId,
              input.channel,
              input.isGroup ? 1 : 0,
              fromTurnId,
              toTurnId,
              validatedSummary.summary,
              now
            );
          episode = {
            id: epId,
            sessionId: input.sessionId,
            channel: input.channel,
            isGroup: input.isGroup,
            fromTurnId,
            toTurnId,
            summary: validatedSummary.summary,
            createdAt: now,
          };
        } else if (!validatedSummary.ok) {
          skippedReasons.push(`summary: ${validatedSummary.error}`);
        }
      }

      return {
        appliedCount,
        skippedCount: skippedReasons.length,
        skippedReasons,
        createdIds,
        updatedIds,
        supersededIds,
        episode,
      };
    });

    return tx();
  }

  close(): void {
    this.db.close();
  }
}
