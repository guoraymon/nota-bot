import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CnWorkdayCalendar,
  formatDateInTimeZone,
  isStandardWeekday,
  parseHolidayYearPayload,
  parseYearMonthDay,
} from "./workday-calendar";

function makeTempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "nota-bot-holiday-"));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const silentLogger = {
  log: () => {},
  warn: () => {},
};

describe("CnWorkdayCalendar", () => {
  test("validates date helpers and falls back to standard Mon-Fri when no data exists", () => {
    const tmp = makeTempDir();
    try {
      expect(parseYearMonthDay("2026-12-30")).toEqual({ year: 2026, month: 12, day: 30 });
      expect(() => parseYearMonthDay("2026-02-30")).toThrow();
      expect(() => parseYearMonthDay("2026/12/30")).toThrow();

      // 2026-12-30 is Wednesday, 2026-12-26 is Saturday, 2026-12-27 is Sunday
      expect(isStandardWeekday("2026-12-30")).toBe(true);
      expect(isStandardWeekday("2026-12-26")).toBe(false);
      expect(isStandardWeekday("2026-12-27")).toBe(false);

      const cal = new CnWorkdayCalendar({ cacheDir: tmp.dir, logger: silentLogger });
      expect(cal.hasYearData(2026)).toBe(false);
      expect(cal.isWorkday("2026-12-30")).toBe(true);
      expect(cal.isWorkday("2026-12-26")).toBe(false);
      expect(cal.previousWorkday("2026-12-28")).toBe("2026-12-25"); // Mon -> Fri
    } finally {
      tmp.cleanup();
    }
  });

  test("applies holiday and makeup workday overrides, persists to disk, and reloads without refetching", async () => {
    const tmp = makeTempDir();
    try {
      const payload = {
        year: 2026,
        days: [
          { name: "元旦", date: "2026-01-01", isOffDay: true }, // Thu -> off
          { name: "元旦", date: "2026-01-02", isOffDay: true }, // Fri -> off
          { name: "元旦", date: "2026-01-03", isOffDay: true }, // Sat -> off
          { name: "元旦", date: "2026-01-04", isOffDay: false }, // Sun -> makeup workday
        ],
      };

      let fetchCalls = 0;
      const updatedYears: number[][] = [];
      const cal = new CnWorkdayCalendar({
        cacheDir: tmp.dir,
        logger: silentLogger,
        fetchFn: async () => {
          fetchCalls += 1;
          return new Response(JSON.stringify(payload), { status: 200 });
        },
        onUpdated: (years) => updatedYears.push([...years]),
      });

      const changed = await cal.ensureYears([2026, 2026]);
      expect(changed).toBe(true);
      expect(fetchCalls).toBe(1);
      expect(updatedYears).toEqual([[2026]]);
      expect(existsSync(join(tmp.dir, "2026.json"))).toBe(true);

      expect(cal.isWorkday("2026-01-01")).toBe(false);
      expect(cal.isWorkday("2026-01-02")).toBe(false);
      expect(cal.isWorkday("2026-01-04")).toBe(true); // makeup Sunday
      expect(cal.previousWorkday("2026-01-04")).toBe("2025-12-31");
      expect(cal.previousWorkday("2026-01-05")).toBe("2026-01-04");

      // A fresh instance loads from disk cache without hitting fetch.
      let fetchCalls2 = 0;
      const reloaded = new CnWorkdayCalendar({
        cacheDir: tmp.dir,
        logger: silentLogger,
        fetchFn: async () => {
          fetchCalls2 += 1;
          throw new Error("should not fetch");
        },
      });
      expect(await reloaded.ensureYear(2026)).toBe(false);
      expect(fetchCalls2).toBe(0);
      expect(reloaded.hasYearData(2026)).toBe(true);
      expect(reloaded.isWorkday("2026-01-01")).toBe(false);
      expect(reloaded.isWorkday("2026-01-04")).toBe(true);
    } finally {
      tmp.cleanup();
    }
  });

  test("falls back to secondary mirror when primary URL fails", async () => {
    const tmp = makeTempDir();
    try {
      const requested: string[] = [];
      const cal = new CnWorkdayCalendar({
        cacheDir: tmp.dir,
        logger: silentLogger,
        urlsForYear: (year) => [`https://primary.test/${year}.json`, `https://mirror.test/${year}.json`],
        fetchFn: async (url) => {
          requested.push(url);
          if (url.includes("primary.test")) {
            return new Response("server error", { status: 500 });
          }
          return new Response(
            JSON.stringify({
              year: 2026,
              days: [{ name: "国庆节", date: "2026-10-01", isOffDay: true }],
            }),
            { status: 200 }
          );
        },
      });

      expect(await cal.ensureYear(2026)).toBe(true);
      expect(requested).toEqual([
        "https://primary.test/2026.json",
        "https://mirror.test/2026.json",
      ]);
      expect(cal.isWorkday("2026-10-01")).toBe(false);
    } finally {
      tmp.cleanup();
    }
  });

  test("respects retry backoff on 404 without writing dirty cache files", async () => {
    const tmp = makeTempDir();
    try {
      let now = Date.parse("2026-12-30T01:00:00Z");
      let fetchCalls = 0;
      const cal = new CnWorkdayCalendar({
        cacheDir: tmp.dir,
        clock: () => now,
        retryBackoffMs: 24 * 60 * 60 * 1000,
        logger: silentLogger,
        urlsForYear: (year) => [`https://primary.test/${year}.json`],
        fetchFn: async () => {
          fetchCalls += 1;
          return new Response("Not Found", { status: 404 });
        },
      });

      expect(await cal.ensureYear(2027)).toBe(false);
      expect(fetchCalls).toBe(1);
      expect(existsSync(join(tmp.dir, "2027.json"))).toBe(false);

      // Within 24h backoff -> no retry.
      now += 6 * 60 * 60 * 1000;
      expect(await cal.ensureYear(2027)).toBe(false);
      expect(fetchCalls).toBe(1);

      // After 24h backoff -> retries.
      now += 19 * 60 * 60 * 1000;
      expect(await cal.ensureYear(2027)).toBe(false);
      expect(fetchCalls).toBe(2);
    } finally {
      tmp.cleanup();
    }
  });

  test("refreshes stale cache and triggers onUpdated only when data changes", async () => {
    const tmp = makeTempDir();
    try {
      let now = Date.parse("2026-12-30T01:00:00Z");
      let version = 1;
      const updatedCalls: number[][] = [];
      const cal = new CnWorkdayCalendar({
        cacheDir: tmp.dir,
        clock: () => now,
        refreshIntervalMs: 1000,
        logger: silentLogger,
        urlsForYear: (year) => [`https://primary.test/${year}.json`],
        onUpdated: (years) => updatedCalls.push([...years]),
        fetchFn: async () => {
          const days =
            version === 1
              ? [{ name: "元旦", date: "2026-01-01", isOffDay: true }]
              : [
                  { name: "元旦", date: "2026-01-01", isOffDay: true },
                  { name: "临时调休", date: "2026-01-02", isOffDay: true },
                ];
          return new Response(JSON.stringify({ year: 2026, days }), { status: 200 });
        },
      });

      expect(await cal.ensureYears([2026])).toBe(true);
      expect(updatedCalls).toEqual([[2026]]);

      // Same payload after TTL -> no update event.
      now += 2000;
      expect(await cal.ensureYears([2026])).toBe(false);
      expect(updatedCalls).toEqual([[2026]]);

      // Changed payload after TTL -> updates and notifies.
      version = 2;
      now += 2000;
      expect(await cal.ensureYears([2026])).toBe(true);
      expect(updatedCalls).toEqual([[2026], [2026]]);
      expect(cal.isWorkday("2026-01-02")).toBe(false);
    } finally {
      tmp.cleanup();
    }
  });

  test("handles corrupted local cache and invalid payload gracefully", () => {
    const tmp = makeTempDir();
    try {
      mkdirSync(tmp.dir, { recursive: true });
      writeFileSync(join(tmp.dir, "2026.json"), "{broken json", "utf8");

      const cal = new CnWorkdayCalendar({ cacheDir: tmp.dir, logger: silentLogger });
      expect(cal.hasYearData(2026)).toBe(false);
      expect(cal.isWorkday("2026-12-30")).toBe(true);

      expect(() => parseHolidayYearPayload({ year: 2025, days: [] }, 2026)).toThrow(/mismatch/);
      expect(() => parseHolidayYearPayload({ year: 2026, days: "bad" }, 2026)).toThrow(/array/);
    } finally {
      tmp.cleanup();
    }
  });

  test("isWorkdayAt respects timezone boundary", () => {
    const tmp = makeTempDir();
    try {
      const cal = new CnWorkdayCalendar({ cacheDir: tmp.dir, logger: silentLogger });
      // 2026-12-25T16:30:00Z is Friday 16:30 UTC, Saturday 00:30 Asia/Shanghai
      const ts = Date.parse("2026-12-25T16:30:00Z");
      expect(formatDateInTimeZone(ts, "UTC")).toBe("2026-12-25");
      expect(formatDateInTimeZone(ts, "Asia/Shanghai")).toBe("2026-12-26");
      expect(cal.isWorkdayAt(ts, "UTC")).toBe(true);
      expect(cal.isWorkdayAt(ts, "Asia/Shanghai")).toBe(false);
    } finally {
      tmp.cleanup();
    }
  });
});
