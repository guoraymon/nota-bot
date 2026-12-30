import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DEFAULT_JOB_TIMEOUT_MS, nextRunAt, RUN_HISTORY_LIMIT, type WorkdayChecker } from "./rules";
import type {
  ConfigScheduledJobSpec,
  DeliveryTarget,
  ScheduledJob,
  ScheduledJobDisabledReason,
  ScheduledJobSource,
  ScheduledJobState,
  ScheduledRun,
  ScheduledRunSkipReason,
  ScheduledRunStatus,
  ScheduledRunTrigger,
  ScheduleRule,
} from "./types";

interface JobRow {
  id: string;
  name: string;
  source: string;
  task_type: string;
  task_config_json: string;
  session_id: string | null;
  creator_user_id: string | null;
  targets_json: string;
  schedule_type: string;
  cron_expr: string | null;
  timezone: string | null;
  workdays_only: number | null;
  run_at: string | null;
  timeout_ms: number;
  state: string;
  disabled_reason: string | null;
  next_run_at: number | null;
  last_run_at: number | null;
  last_status: string | null;
  last_result_summary: string | null;
  consecutive_failures: number;
  state_json: string | null;
  created_at: number;
  updated_at: number;
}

interface RunRow {
  id: string;
  job_id: string;
  trigger: string;
  scheduled_at: number;
  started_at: number | null;
  finished_at: number | null;
  status: string;
  skip_reason: string | null;
  missed_count: number | null;
  output: string | null;
  error: string | null;
  silent: number | null;
}

export interface ScheduleStoreOptions {
  /** Path to SQLite database file, or ":memory:" for in-memory testing. */
  dbPath?: string;
}

export interface ListJobsFilter {
  source?: ScheduledJobSource;
  sessionId?: string;
  state?: ScheduledJobState;
  taskType?: string;
}

function rowToJob(row: JobRow): ScheduledJob {
  const schedule: ScheduleRule =
    row.schedule_type === "at"
      ? { type: "at", at: row.run_at ?? "" }
      : {
          type: "cron",
          expr: row.cron_expr ?? "",
          timezone: row.timezone ?? "Asia/Shanghai",
          ...(row.workdays_only === 1 ? { workdaysOnly: true } : {}),
        };

  let taskConfig: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.task_config_json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      taskConfig = parsed as Record<string, unknown>;
    }
  } catch {
    taskConfig = {};
  }

  let targets: DeliveryTarget[] = [];
  try {
    const parsed = JSON.parse(row.targets_json);
    if (Array.isArray(parsed)) {
      targets = parsed as DeliveryTarget[];
    }
  } catch {
    targets = [];
  }

  let stateData: unknown = undefined;
  if (row.state_json !== null) {
    try {
      stateData = JSON.parse(row.state_json);
    } catch {
      stateData = undefined;
    }
  }

  return {
    id: row.id,
    name: row.name,
    source: row.source === "config" ? "config" : "chat",
    taskType: row.task_type,
    taskConfig,
    sessionId: row.session_id ?? undefined,
    creatorUserId: row.creator_user_id ?? undefined,
    targets,
    schedule,
    timeoutMs: row.timeout_ms,
    state: row.state as ScheduledJobState,
    disabledReason: (row.disabled_reason as ScheduledJobDisabledReason | null) ?? undefined,
    nextRunAt: row.next_run_at ?? undefined,
    lastRunAt: row.last_run_at ?? undefined,
    lastStatus: (row.last_status as ScheduledRunStatus | null) ?? undefined,
    lastResultSummary: row.last_result_summary ?? undefined,
    consecutiveFailures: row.consecutive_failures,
    stateData,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToRun(row: RunRow): ScheduledRun {
  return {
    id: row.id,
    jobId: row.job_id,
    trigger: row.trigger as ScheduledRunTrigger,
    scheduledAt: row.scheduled_at,
    startedAt: row.started_at ?? undefined,
    finishedAt: row.finished_at ?? undefined,
    status: row.status as ScheduledRunStatus,
    skipReason: (row.skip_reason as ScheduledRunSkipReason | null) ?? undefined,
    missedCount: row.missed_count ?? undefined,
    output: row.output ?? undefined,
    error: row.error ?? undefined,
    silent: row.silent === null ? undefined : row.silent === 1,
  };
}

function schedulesEqual(a: ScheduleRule, b: ScheduleRule): boolean {
  if (a.type !== b.type) return false;
  if (a.type === "at" && b.type === "at") {
    return a.at === b.at;
  }
  if (a.type === "cron" && b.type === "cron") {
    return (
      a.expr.trim() === b.expr.trim() &&
      a.timezone === b.timezone &&
      Boolean(a.workdaysOnly) === Boolean(b.workdaysOnly)
    );
  }
  return false;
}

export class ScheduleStore {
  private readonly db: Database;

  constructor(options: ScheduleStoreOptions = {}) {
    const dbPath = options.dbPath ?? resolve(".schedule", "schedule.db");
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS scheduled_jobs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        source TEXT NOT NULL,
        task_type TEXT NOT NULL,
        task_config_json TEXT NOT NULL DEFAULT '{}',
        session_id TEXT,
        creator_user_id TEXT,
        targets_json TEXT NOT NULL DEFAULT '[]',
        schedule_type TEXT NOT NULL,
        cron_expr TEXT,
        timezone TEXT,
        workdays_only INTEGER NOT NULL DEFAULT 0,
        run_at TEXT,
        timeout_ms INTEGER NOT NULL,
        state TEXT NOT NULL,
        disabled_reason TEXT,
        next_run_at INTEGER,
        last_run_at INTEGER,
        last_status TEXT,
        last_result_summary TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        state_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_jobs_active_next
        ON scheduled_jobs (state, next_run_at);

      CREATE TABLE IF NOT EXISTS scheduled_runs (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        trigger TEXT NOT NULL,
        scheduled_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        status TEXT NOT NULL,
        skip_reason TEXT,
        missed_count INTEGER,
        output TEXT,
        error TEXT,
        silent INTEGER,
        FOREIGN KEY (job_id) REFERENCES scheduled_jobs(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_runs_job_sched
        ON scheduled_runs (job_id, scheduled_at DESC);

      CREATE INDEX IF NOT EXISTS idx_runs_running
        ON scheduled_runs (status);
    `);

    const cols = this.db.query("PRAGMA table_info(scheduled_jobs)").all() as Array<{
      name: string;
    }>;
    if (!cols.some((c) => c.name === "workdays_only")) {
      this.db.exec(
        "ALTER TABLE scheduled_jobs ADD COLUMN workdays_only INTEGER NOT NULL DEFAULT 0;"
      );
    }
  }

  getJob(id: string): ScheduledJob | undefined {
    const row = this.db.query("SELECT * FROM scheduled_jobs WHERE id = ?").get(id) as JobRow | null;
    return row ? rowToJob(row) : undefined;
  }

  listJobs(filter: ListJobsFilter = {}): ScheduledJob[] {
    const clauses: string[] = [];
    const params: string[] = [];

    if (filter.source) {
      clauses.push("source = ?");
      params.push(filter.source);
    }
    if (filter.sessionId) {
      clauses.push("session_id = ?");
      params.push(filter.sessionId);
    }
    if (filter.state) {
      clauses.push("state = ?");
      params.push(filter.state);
    }
    if (filter.taskType) {
      clauses.push("task_type = ?");
      params.push(filter.taskType);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .query(`SELECT * FROM scheduled_jobs ${where} ORDER BY created_at ASC, id ASC`)
      .all(...params) as JobRow[];
    return rows.map(rowToJob);
  }

  saveJob(job: ScheduledJob): void {
    this.db
      .prepare(
        `
        INSERT INTO scheduled_jobs (
          id, name, source, task_type, task_config_json,
          session_id, creator_user_id, targets_json,
          schedule_type, cron_expr, timezone, workdays_only, run_at,
          timeout_ms, state, disabled_reason,
          next_run_at, last_run_at, last_status, last_result_summary,
          consecutive_failures, state_json, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?
        )
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          source = excluded.source,
          task_type = excluded.task_type,
          task_config_json = excluded.task_config_json,
          session_id = excluded.session_id,
          creator_user_id = excluded.creator_user_id,
          targets_json = excluded.targets_json,
          schedule_type = excluded.schedule_type,
          cron_expr = excluded.cron_expr,
          timezone = excluded.timezone,
          workdays_only = excluded.workdays_only,
          run_at = excluded.run_at,
          timeout_ms = excluded.timeout_ms,
          state = excluded.state,
          disabled_reason = excluded.disabled_reason,
          next_run_at = excluded.next_run_at,
          last_run_at = excluded.last_run_at,
          last_status = excluded.last_status,
          last_result_summary = excluded.last_result_summary,
          consecutive_failures = excluded.consecutive_failures,
          state_json = excluded.state_json,
          updated_at = excluded.updated_at
        `
      )
      .run(
        job.id,
        job.name,
        job.source,
        job.taskType,
        JSON.stringify(job.taskConfig),
        job.sessionId ?? null,
        job.creatorUserId ?? null,
        JSON.stringify(job.targets),
        job.schedule.type,
        job.schedule.type === "cron" ? job.schedule.expr.trim() : null,
        job.schedule.type === "cron" ? job.schedule.timezone : null,
        job.schedule.type === "cron" && job.schedule.workdaysOnly ? 1 : 0,
        job.schedule.type === "at" ? job.schedule.at : null,
        job.timeoutMs,
        job.state,
        job.disabledReason ?? null,
        job.nextRunAt ?? null,
        job.lastRunAt ?? null,
        job.lastStatus ?? null,
        job.lastResultSummary ?? null,
        job.consecutiveFailures,
        job.stateData !== undefined ? JSON.stringify(job.stateData) : null,
        job.createdAt,
        job.updatedAt
      );
  }

  deleteJob(id: string): boolean {
    const res = this.db.prepare("DELETE FROM scheduled_jobs WHERE id = ?").run(id);
    return res.changes > 0;
  }

  updateJobStateData(jobId: string, stateData: unknown, updatedAt = Date.now()): void {
    this.db
      .prepare("UPDATE scheduled_jobs SET state_json = ?, updated_at = ? WHERE id = ?")
      .run(stateData !== undefined ? JSON.stringify(stateData) : null, updatedAt, jobId);
  }

  /**
   * Synchronize config-defined jobs into SQLite.
   * - Preserves runtime stateData, history, lastRunAt/status/summary, consecutiveFailures, and manual pause.
   * - Removes stale config jobs no longer present in `specs`; chat jobs are untouched.
   */
  syncConfigJobs(
    specs: readonly ConfigScheduledJobSpec[],
    now = Date.now(),
    isWorkday?: WorkdayChecker
  ): void {
    const tx = this.db.transaction(() => {
      const existingConfigJobs = this.listJobs({ source: "config" });
      const existingById = new Map(existingConfigJobs.map((j) => [j.id, j]));
      const activeSpecIds = new Set(specs.map((s) => s.id));

      for (const spec of specs) {
        const enabled = spec.enabled !== false;
        const timeoutMs = spec.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
        const prev = existingById.get(spec.id);

        if (!prev) {
          const state: ScheduledJobState = enabled ? "active" : "paused";
          this.saveJob({
            id: spec.id,
            name: spec.name,
            source: "config",
            taskType: spec.type,
            taskConfig: spec.config,
            targets: spec.targets,
            schedule: spec.schedule,
            timeoutMs,
            state,
            nextRunAt: state === "active" ? nextRunAt(spec.schedule, now, isWorkday) : undefined,
            consecutiveFailures: 0,
            createdAt: now,
            updatedAt: now,
          });
          continue;
        }

        const scheduleChanged = !schedulesEqual(prev.schedule, spec.schedule);
        let state: ScheduledJobState;
        if (!enabled) {
          state = "paused";
        } else if (prev.state === "paused" || prev.state === "disabled" || prev.state === "archived") {
          state = prev.state;
        } else {
          state = "active";
        }

        const next =
          state === "active"
            ? scheduleChanged || prev.nextRunAt === undefined
              ? nextRunAt(spec.schedule, now, isWorkday)
              : prev.nextRunAt
            : undefined;

        this.saveJob({
          ...prev,
          name: spec.name,
          taskType: spec.type,
          taskConfig: spec.config,
          targets: spec.targets,
          schedule: spec.schedule,
          timeoutMs,
          state,
          disabledReason: state === "disabled" ? prev.disabledReason : undefined,
          nextRunAt: next,
          updatedAt: now,
        });
      }

      for (const prev of existingConfigJobs) {
        if (!activeSpecIds.has(prev.id)) {
          this.deleteJob(prev.id);
        }
      }
    });

    tx();
  }

  getRun(id: string): ScheduledRun | undefined {
    const row = this.db.query("SELECT * FROM scheduled_runs WHERE id = ?").get(id) as RunRow | null;
    return row ? rowToRun(row) : undefined;
  }

  listRuns(jobId: string, limit = 50): ScheduledRun[] {
    const rows = this.db
      .query(
        "SELECT * FROM scheduled_runs WHERE job_id = ? ORDER BY scheduled_at DESC, rowid DESC LIMIT ?"
      )
      .all(jobId, limit) as RunRow[];
    return rows.map(rowToRun);
  }

  listRunningRuns(): ScheduledRun[] {
    const rows = this.db
      .query("SELECT * FROM scheduled_runs WHERE status = 'running'")
      .all() as RunRow[];
    return rows.map(rowToRun);
  }

  hasRunningRun(jobId: string): boolean {
    const row = this.db
      .query("SELECT 1 FROM scheduled_runs WHERE job_id = ? AND status = 'running' LIMIT 1")
      .get(jobId);
    return row !== null;
  }

  saveRun(run: ScheduledRun): void {
    this.db
      .prepare(
        `
        INSERT INTO scheduled_runs (
          id, job_id, trigger, scheduled_at, started_at, finished_at,
          status, skip_reason, missed_count, output, error, silent
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          started_at = excluded.started_at,
          finished_at = excluded.finished_at,
          status = excluded.status,
          skip_reason = excluded.skip_reason,
          missed_count = excluded.missed_count,
          output = excluded.output,
          error = excluded.error,
          silent = excluded.silent
        `
      )
      .run(
        run.id,
        run.jobId,
        run.trigger,
        run.scheduledAt,
        run.startedAt ?? null,
        run.finishedAt ?? null,
        run.status,
        run.skipReason ?? null,
        run.missedCount ?? null,
        run.output ?? null,
        run.error ?? null,
        run.silent === undefined ? null : run.silent ? 1 : 0
      );

    // Trim oldest runs beyond RUN_HISTORY_LIMIT per job.
    this.db
      .prepare(
        `
        DELETE FROM scheduled_runs
        WHERE job_id = ?
          AND id NOT IN (
            SELECT id FROM scheduled_runs
            WHERE job_id = ?
            ORDER BY scheduled_at DESC, rowid DESC
            LIMIT ?
          )
        `
      )
      .run(run.jobId, run.jobId, RUN_HISTORY_LIMIT);
  }

  getNextActiveRunAt(): number | undefined {
    const row = this.db
      .query(
        "SELECT MIN(next_run_at) AS next_at FROM scheduled_jobs WHERE state = 'active' AND next_run_at IS NOT NULL"
      )
      .get() as { next_at: number | null } | null;
    return row?.next_at ?? undefined;
  }

  listDueJobs(now: number): ScheduledJob[] {
    const rows = this.db
      .query(
        "SELECT * FROM scheduled_jobs WHERE state = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC"
      )
      .all(now) as JobRow[];
    return rows.map(rowToJob);
  }

  close(): void {
    this.db.close();
  }
}
