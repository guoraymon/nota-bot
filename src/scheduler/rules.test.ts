import { describe, expect, test } from "bun:test";
import {
  AT_GRACE_MS,
  graceWindow,
  MINUTE_MS,
  nextRunAt,
  resolveDue,
  upcomingRuns,
  validateRule,
} from "./rules";
import type { ScheduleRule } from "./types";

describe("scheduler rules", () => {
  test("validates 5-field cron with timezone and rejects invalid rules", () => {
    expect(() =>
      validateRule({ type: "cron", expr: "30 9 * * *", timezone: "Asia/Shanghai" })
    ).not.toThrow();

    expect(() =>
      validateRule({ type: "cron", expr: "0 30 9 * * *", timezone: "Asia/Shanghai" })
    ).toThrow(/5 fields/);

    expect(() =>
      validateRule({ type: "cron", expr: "30 9 * * *", timezone: "Mars/Olympus" })
    ).toThrow(/timezone/i);

    expect(() =>
      validateRule({ type: "cron", expr: "* * * * *", timezone: "Asia/Shanghai" })
    ).toThrow(/frequent/i);

    expect(() =>
      validateRule(
        { type: "cron", expr: "* * * * *", timezone: "Asia/Shanghai" },
        { minIntervalMs: 0 }
      )
    ).not.toThrow();

    expect(() =>
      validateRule({ type: "at", at: "not-a-date" })
    ).toThrow(/Invalid one-shot time/);

    const now = Date.parse("2026-12-29T02:00:00Z");
    expect(() =>
      validateRule({ type: "at", at: "2026-12-29T01:00:00Z" }, { now })
    ).toThrow(/future/);
    expect(() =>
      validateRule({ type: "at", at: "2026-12-29T03:00:00Z" }, { now })
    ).not.toThrow();
  });

  test("computes nextRunAt and upcomingRuns respecting timezone", () => {
    // 2026-12-29 01:00:00Z is 2026-12-29 09:00:00 Asia/Shanghai
    const base = Date.parse("2026-12-29T01:00:00Z");
    const rule: ScheduleRule = { type: "cron", expr: "30 9 * * *", timezone: "Asia/Shanghai" };

    const first = nextRunAt(rule, base);
    expect(first).toBe(Date.parse("2026-12-29T01:30:00Z"));

    const nextThree = upcomingRuns(rule, base, 3);
    expect(nextThree).toEqual([
      Date.parse("2026-12-29T01:30:00Z"),
      Date.parse("2026-12-30T01:30:00Z"),
      Date.parse("2026-12-31T01:30:00Z"),
    ]);

    const atRule: ScheduleRule = { type: "at", at: "2026-12-29T02:00:00Z" };
    expect(nextRunAt(atRule, base)).toBe(Date.parse("2026-12-29T02:00:00Z"));
    expect(nextRunAt(atRule, Date.parse("2026-12-29T02:00:00Z"))).toBeUndefined();
  });

  test("clamps graceWindow between 2 minutes and 2 hours", () => {
    const daily: Extract<ScheduleRule, { type: "cron" }> = {
      type: "cron",
      expr: "30 9 * * *",
      timezone: "Asia/Shanghai",
    };
    expect(graceWindow(daily, Date.parse("2026-12-29T01:30:00Z"))).toBe(120 * MINUTE_MS);

    const hourly: Extract<ScheduleRule, { type: "cron" }> = {
      type: "cron",
      expr: "0 * * * *",
      timezone: "UTC",
    };
    expect(graceWindow(hourly, Date.parse("2026-12-29T01:00:00Z"))).toBe(30 * MINUTE_MS);
  });

  test("resolveDue handles catch-up and merges missed cron slots", () => {
    const daily: ScheduleRule = { type: "cron", expr: "30 9 * * *", timezone: "Asia/Shanghai" };
    const day1 = Date.parse("2026-12-29T01:30:00Z");

    // 10 minutes late: catch up once, 0 missed.
    const resCatchUp = resolveDue(daily, day1, day1 + 10 * MINUTE_MS);
    expect(resCatchUp).toEqual({
      run: true,
      missed: 0,
      next: Date.parse("2026-12-30T01:30:00Z"),
    });

    // 2 days and 10 minutes late: day1 and day2 missed, day3 caught up.
    const day3Plus10 = Date.parse("2026-12-31T01:40:00Z");
    const resMerged = resolveDue(daily, day1, day3Plus10);
    expect(resMerged).toEqual({
      run: true,
      missed: 2,
      next: Date.parse("2027-01-01T01:30:00Z"),
    });

    // 4 hours late: outside 2h grace window, all missed.
    const resAllMissed = resolveDue(daily, day1, day1 + 4 * 60 * MINUTE_MS);
    expect(resAllMissed).toEqual({
      run: false,
      missed: 1,
      next: Date.parse("2026-12-30T01:30:00Z"),
    });
  });

  test("resolveDue handles one-shot grace window", () => {
    const at = Date.parse("2026-12-29T02:00:00Z");
    const rule: ScheduleRule = { type: "at", at: "2026-12-29T02:00:00Z" };

    expect(resolveDue(rule, at, at + AT_GRACE_MS)).toEqual({
      run: true,
      missed: 0,
      next: undefined,
    });
    expect(resolveDue(rule, at, at + AT_GRACE_MS + 1)).toEqual({
      run: false,
      missed: 1,
      next: undefined,
    });
  });
});
