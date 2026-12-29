import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  authorizeForget,
  authorizeWrite,
  normalizeTags,
  validateMemoryContent,
  visibleIn,
} from "./rules";
import type {
  MemoryActor,
  MemoryChannel,
  MemoryFact,
  MemoryScope,
  MemorySubject,
  MemoryTarget,
  MemoryTrust,
  MemoryView,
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

export interface MemoryStoreOptions {
  /** Path to SQLite database file, or ":memory:" for in-memory testing. */
  dbPath?: string;
}

export interface SaveMemoryInput {
  actor: MemoryActor;
  content: string;
  target?: MemoryTarget;
  tags?: readonly string[];
  via?: "tool" | "admin";
}

function generateFactId(): string {
  return `mem_${randomBytes(4).toString("hex")}`;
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
      via: row.source_via === "admin" ? "admin" : "tool",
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
    `);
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
      clauses.push("revoked_at IS NULL");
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

  close(): void {
    this.db.close();
  }
}
