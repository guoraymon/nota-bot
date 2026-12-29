import { Cron } from "croner";
import type { ScheduleRule } from "./types";

export const MAX_CONSECUTIVE_FAILURES = 3;
export const RUN_HISTORY_LIMIT = 100;
export const MINUTE_MS = 60_000;
export const MIN_CRON_INTERVAL_MS = 5 * MINUTE_MS;
export const AT_GRACE_MS = 120 * MINUTE_MS;
export const DEFAULT_JOB_TIMEOUT_MS = 10 * MINUTE_MS;
export const DEFAULT_TIMEZONE =
  Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";

export interface ValidateRuleOptions {
  /** Minimum allowed interval between consecutive cron runs. Pass 0 to disable. */
  minIntervalMs?: number;
  /** Optional reference timestamp; when provided, `at` rules must be strictly in the future. */
  now?: number;
}

/**
 * Validate a schedule rule:
 * - `cron`: 5-field expression with a valid IANA timezone and minimum interval check.
 * - `at`: parseable ISO 8601 datetime string.
 */
export function validateRule(rule: ScheduleRule, options: ValidateRuleOptions = {}): void {
  if (rule.type === "at") {
    const parsed = Date.parse(rule.at);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid one-shot time: "${rule.at}"`);
    }
    if (options.now !== undefined && parsed <= options.now) {
      throw new Error(`One-shot time must be in the future: "${rule.at}"`);
    }
    return;
  }

  if (rule.type !== "cron") {
    throw new Error(`Unsupported schedule rule type: "${String((rule as { type?: unknown }).type)}"`);
  }

  if (!rule.timezone || typeof rule.timezone !== "string") {
    throw new Error("Cron timezone is required");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: rule.timezone });
  } catch {
    throw new Error(`Invalid timezone: "${rule.timezone}"`);
  }

  const expr = rule.expr.trim();
  if (expr.split(/\s+/).length !== 5) {
    throw new Error(`Invalid cron expression (expected 5 fields): "${rule.expr}"`);
  }

  let cron: Cron;
  try {
    cron = new Cron(expr, { timezone: rule.timezone, paused: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid cron expression "${rule.expr}": ${msg}`);
  }

  const minIntervalMs = options.minIntervalMs ?? MIN_CRON_INTERVAL_MS;
  if (minIntervalMs > 0) {
    const probeStart = new Date(options.now ?? Date.now());
    let prev: number | undefined = cron.nextRun(probeStart)?.getTime();
    if (prev === undefined) {
      throw new Error(`Cron expression "${rule.expr}" has no upcoming runs`);
    }
    for (let i = 0; i < 3; i++) {
      const next: number | undefined = cron.nextRun(new Date(prev))?.getTime();
      if (next === undefined) break;
      const interval = next - prev;
      if (interval < minIntervalMs) {
        const minMinutes = Math.round(minIntervalMs / MINUTE_MS);
        throw new Error(
          `Cron interval is too frequent (minimum ${minMinutes} minute(s) between runs)`
        );
      }
      prev = next;
    }
  }
}

/** Return the next trigger timestamp strictly after `after`, or undefined if none exists. */
export function nextRunAt(rule: ScheduleRule, after: number): number | undefined {
  if (rule.type === "at") {
    const at = Date.parse(rule.at);
    return Number.isFinite(at) && at > after ? at : undefined;
  }
  return new Cron(rule.expr.trim(), { timezone: rule.timezone, paused: true })
    .nextRun(new Date(after))
    ?.getTime();
}

/** Return up to `count` upcoming trigger timestamps strictly after `after`. */
export function upcomingRuns(rule: ScheduleRule, after: number, count: number): number[] {
  const runs: number[] = [];
  let cursor = nextRunAt(rule, after);
  while (cursor !== undefined && runs.length < count) {
    runs.push(cursor);
    cursor = nextRunAt(rule, cursor);
  }
  return runs;
}

/**
 * Grace window for catching up a missed cron slot:
 * half the interval to the next slot, clamped to [2 minutes, 2 hours].
 */
export function graceWindow(
  rule: Extract<ScheduleRule, { type: "cron" }>,
  slot: number
): number {
  const next = nextRunAt(rule, slot) ?? slot;
  return Math.min(Math.max((next - slot) / 2, 2 * MINUTE_MS), 120 * MINUTE_MS);
}

/**
 * Resolve how to handle a due slot at `now`:
 * - `run`: whether to execute a run now (scheduled or catch-up).
 * - `missed`: how many earlier slots were skipped/merged as missed.
 * - `next`: next scheduled trigger timestamp after `now`.
 */
export function resolveDue(
  rule: ScheduleRule,
  due: number,
  now: number
): { readonly run: boolean; readonly missed: number; readonly next: number | undefined } {
  if (rule.type === "at") {
    const run = now - due <= AT_GRACE_MS;
    return { run, missed: run ? 0 : 1, next: undefined };
  }

  let latest = due;
  let slots = 1;
  for (let cursor = nextRunAt(rule, due); cursor !== undefined && cursor <= now; ) {
    latest = cursor;
    slots += 1;
    cursor = nextRunAt(rule, cursor);
  }

  const run = now - latest <= graceWindow(rule, latest);
  return {
    run,
    missed: slots - (run ? 1 : 0),
    next: nextRunAt(rule, now),
  };
}

/** Human-readable representation of a schedule rule for logs and chat replies. */
export function formatScheduleRule(rule: ScheduleRule): string {
  if (rule.type === "at") {
    return `一次性 ${rule.at}`;
  }
  return `cron "${rule.expr}" (${rule.timezone})`;
}
