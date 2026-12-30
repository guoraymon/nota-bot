import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { clampDelta, clampScore, DEFAULT_FAVOUR_OPTIONS, normalizeReason } from "./rules";
import type {
  FavourApplyResult,
  FavourChannel,
  FavourKey,
  FavourLogEntry,
  FavourLogSource,
  FavourOptions,
  FavourRecord,
} from "./types";

interface FavourEntryRow {
  channel: string;
  user_id: string;
  display_name: string;
  score: number;
  last_turn_id: string | null;
  last_reason: string;
  updated_at: number;
}

interface FavourLogRow {
  id: number;
  channel: string;
  user_id: string;
  display_name: string;
  before_score: number;
  after_score: number;
  delta: number;
  reason: string;
  source: string;
  created_at: number;
}

export interface FavourStoreOptions {
  /** Path to SQLite database file, or ":memory:" for in-memory testing. */
  dbPath?: string;
  favourOptions?: FavourOptions;
}

function rowToRecord(row: FavourEntryRow): FavourRecord {
  return {
    channel: row.channel as FavourChannel,
    userId: row.user_id,
    displayName: row.display_name,
    score: row.score,
    ...(row.last_turn_id ? { lastTurnId: row.last_turn_id } : {}),
    lastReason: row.last_reason,
    updatedAt: row.updated_at,
  };
}

function rowToLog(row: FavourLogRow): FavourLogEntry {
  return {
    id: row.id,
    channel: row.channel as FavourChannel,
    userId: row.user_id,
    displayName: row.display_name,
    beforeScore: row.before_score,
    afterScore: row.after_score,
    delta: row.delta,
    reason: row.reason,
    source: (row.source === "admin" ? "admin" : "tag") as FavourLogSource,
    createdAt: row.created_at,
  };
}

export class FavourStore {
  readonly options: FavourOptions;
  private readonly db: Database;

  constructor(storeOptions: FavourStoreOptions = {}) {
    this.options = storeOptions.favourOptions ?? DEFAULT_FAVOUR_OPTIONS;
    const dbPath = storeOptions.dbPath ?? resolve(".memory/favour.db");
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS favour_entries (
        channel TEXT NOT NULL,
        user_id TEXT NOT NULL,
        display_name TEXT NOT NULL DEFAULT '',
        score INTEGER NOT NULL DEFAULT 0,
        last_turn_id TEXT,
        last_reason TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (channel, user_id)
      );

      CREATE TABLE IF NOT EXISTS favour_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel TEXT NOT NULL,
        user_id TEXT NOT NULL,
        display_name TEXT NOT NULL DEFAULT '',
        before_score INTEGER NOT NULL,
        after_score INTEGER NOT NULL,
        delta INTEGER NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_favour_logs_created
        ON favour_logs (created_at DESC);

      CREATE INDEX IF NOT EXISTS idx_favour_logs_member
        ON favour_logs (channel, user_id, created_at DESC);
    `);
  }

  private getRow(key: FavourKey): FavourEntryRow | null {
    return this.db
      .query("SELECT * FROM favour_entries WHERE channel = ? AND user_id = ?")
      .get(key.channel, key.userId) as FavourEntryRow | null;
  }

  has(key: FavourKey): boolean {
    return this.getRow(key) !== null;
  }

  get(key: FavourKey): FavourRecord {
    const row = this.getRow(key);
    if (row) {
      return rowToRecord(row);
    }
    return {
      channel: key.channel,
      userId: key.userId,
      displayName: "",
      score: this.options.initial,
      lastReason: "",
      updatedAt: 0,
    };
  }

  ensure(key: FavourKey, displayName?: string, now = Date.now()): FavourRecord {
    const cleanName = (displayName ?? "").trim();
    const row = this.getRow(key);
    if (!row) {
      this.db
        .query(
          `INSERT INTO favour_entries (channel, user_id, display_name, score, last_turn_id, last_reason, updated_at)
           VALUES (?, ?, ?, ?, NULL, '', ?)`
        )
        .run(key.channel, key.userId, cleanName, this.options.initial, now);
      return {
        channel: key.channel,
        userId: key.userId,
        displayName: cleanName,
        score: this.options.initial,
        lastReason: "",
        updatedAt: now,
      };
    }

    if (cleanName && cleanName !== row.display_name) {
      this.db
        .query(
          "UPDATE favour_entries SET display_name = ?, updated_at = ? WHERE channel = ? AND user_id = ?"
        )
        .run(cleanName, now, key.channel, key.userId);
      return rowToRecord({ ...row, display_name: cleanName, updated_at: now });
    }

    return rowToRecord(row);
  }

  applyTurn(
    key: FavourKey,
    input: {
      delta: number;
      reason?: string;
      turnId: string;
      displayName?: string;
      now?: number;
    }
  ): FavourApplyResult {
    const clamped = clampDelta(input.delta, this.options);
    if (clamped === 0) {
      return { ok: false, reason: "zero_delta" };
    }

    const now = input.now ?? Date.now();
    const reason = normalizeReason(input.reason);
    const cleanName = (input.displayName ?? "").trim();

    const run = this.db.transaction((): FavourApplyResult => {
      const existing = this.getRow(key);
      if (existing && existing.last_turn_id === input.turnId) {
        return { ok: false, reason: "adjusted_this_turn" };
      }

      const before: FavourRecord = existing
        ? rowToRecord(existing)
        : {
            channel: key.channel,
            userId: key.userId,
            displayName: cleanName,
            score: this.options.initial,
            lastReason: "",
            updatedAt: 0,
          };

      const afterScore = clampScore(before.score + clamped, this.options);
      const displayName = cleanName || before.displayName;
      const effectiveDelta = afterScore - before.score;

      this.db
        .query(
          `INSERT INTO favour_entries (channel, user_id, display_name, score, last_turn_id, last_reason, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(channel, user_id) DO UPDATE SET
             display_name = excluded.display_name,
             score = excluded.score,
             last_turn_id = excluded.last_turn_id,
             last_reason = excluded.last_reason,
             updated_at = excluded.updated_at`
        )
        .run(key.channel, key.userId, displayName, afterScore, input.turnId, reason, now);

      this.db
        .query(
          `INSERT INTO favour_logs (channel, user_id, display_name, before_score, after_score, delta, reason, source, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'tag', ?)`
        )
        .run(key.channel, key.userId, displayName, before.score, afterScore, effectiveDelta, reason, now);

      const after: FavourRecord = {
        channel: key.channel,
        userId: key.userId,
        displayName,
        score: afterScore,
        lastTurnId: input.turnId,
        lastReason: reason,
        updatedAt: now,
      };

      return { ok: true, before, after, clampedDelta: clamped };
    });

    return run();
  }

  setManual(
    key: FavourKey,
    input: {
      score: number;
      displayName?: string;
      reason?: string;
      now?: number;
    }
  ): FavourRecord {
    if (!Number.isFinite(input.score) || !Number.isInteger(input.score)) {
      throw new Error("Favour score must be a finite integer");
    }
    if (input.score < this.options.min || input.score > this.options.max) {
      throw new Error(`Favour score must be between ${this.options.min} and ${this.options.max}`);
    }

    const now = input.now ?? Date.now();
    const reason = normalizeReason(input.reason) || "管理员手动调整";
    const cleanName = (input.displayName ?? "").trim();

    const run = this.db.transaction((): FavourRecord => {
      const existing = this.getRow(key);
      const beforeScore = existing ? existing.score : this.options.initial;
      const displayName = cleanName || existing?.display_name || "";
      const lastTurnId = existing?.last_turn_id ?? null;

      this.db
        .query(
          `INSERT INTO favour_entries (channel, user_id, display_name, score, last_turn_id, last_reason, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(channel, user_id) DO UPDATE SET
             display_name = excluded.display_name,
             score = excluded.score,
             last_reason = excluded.last_reason,
             updated_at = excluded.updated_at`
        )
        .run(key.channel, key.userId, displayName, input.score, lastTurnId, reason, now);

      this.db
        .query(
          `INSERT INTO favour_logs (channel, user_id, display_name, before_score, after_score, delta, reason, source, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'admin', ?)`
        )
        .run(
          key.channel,
          key.userId,
          displayName,
          beforeScore,
          input.score,
          input.score - beforeScore,
          reason,
          now
        );

      return {
        channel: key.channel,
        userId: key.userId,
        displayName,
        score: input.score,
        ...(lastTurnId ? { lastTurnId } : {}),
        lastReason: reason,
        updatedAt: now,
      };
    });

    return run();
  }

  remove(key: FavourKey): boolean {
    const result = this.db
      .query("DELETE FROM favour_entries WHERE channel = ? AND user_id = ?")
      .run(key.channel, key.userId);
    return result.changes > 0;
  }

  list(filter?: { channel?: FavourChannel; q?: string }): FavourRecord[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (filter?.channel) {
      conditions.push("channel = ?");
      params.push(filter.channel);
    }
    const q = filter?.q?.trim();
    if (q) {
      const like = `%${q}%`;
      conditions.push("(user_id LIKE ? OR display_name LIKE ?)");
      params.push(like, like);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db
      .query(`SELECT * FROM favour_entries ${where} ORDER BY updated_at DESC`)
      .all(...params) as FavourEntryRow[];
    return rows.map(rowToRecord);
  }

  listLogs(filter?: { channel?: FavourChannel; userId?: string; limit?: number }): FavourLogEntry[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (filter?.channel) {
      conditions.push("channel = ?");
      params.push(filter.channel);
    }
    if (filter?.userId) {
      conditions.push("user_id = ?");
      params.push(filter.userId);
    }

    const rawLimit = filter?.limit ?? 50;
    const limit = Math.max(1, Math.min(200, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 50));
    params.push(limit);

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db
      .query(`SELECT * FROM favour_logs ${where} ORDER BY id DESC LIMIT ?`)
      .all(...params) as FavourLogRow[];
    return rows.map(rowToLog);
  }

  close(): void {
    this.db.close();
  }
}
