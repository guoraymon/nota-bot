import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export interface HolidayDayEntry {
  readonly name?: string;
  readonly date: string;
  readonly isOffDay: boolean;
}

export interface HolidayYearFile {
  readonly year: number;
  readonly days: readonly HolidayDayEntry[];
}

export interface WorkdayCalendarLogger {
  log(...args: unknown[]): void;
  warn(...args: unknown[]): void;
}

export interface CnWorkdayCalendarOptions {
  /** Directory storing cached `<year>.json` files. Defaults to `.schedule/holidays`. */
  cacheDir?: string;
  fetchFn?: (url: string, init?: RequestInit) => Promise<Response>;
  clock?: () => number;
  refreshIntervalMs?: number;
  retryBackoffMs?: number;
  fetchTimeoutMs?: number;
  urlsForYear?: (year: number) => readonly string[];
  onUpdated?: (years: readonly number[]) => void;
  logger?: WorkdayCalendarLogger;
}

const DEFAULT_CACHE_DIR = resolve(".schedule", "holidays");
const DEFAULT_REFRESH_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_RETRY_BACKOFF_MS = 24 * 60 * 60 * 1000;
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

function defaultUrlsForYear(year: number): readonly string[] {
  return [
    `https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${year}.json`,
    `https://fastly.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${year}.json`,
  ];
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatUtcDate(date: Date): string {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

export function parseYearMonthDay(dateStr: string): { year: number; month: number; day: number } {
  const match = dateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    throw new Error(`Invalid date format "${dateStr}" (expected YYYY-MM-DD)`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date: "${dateStr}"`);
  }
  return { year, month, day };
}

export function formatDateInTimeZone(timestamp: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(timestamp));
  const year = parts.find((p) => p.type === "year")?.value ?? "1970";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  const day = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${year}-${month}-${day}`;
}

export function isStandardWeekday(dateStr: string): boolean {
  const { year, month, day } = parseYearMonthDay(dateStr);
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return dow >= 1 && dow <= 5;
}

export function parseHolidayYearPayload(raw: unknown, expectedYear: number): Map<string, boolean> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid holiday payload for ${expectedYear}: expected object`);
  }
  const obj = raw as Record<string, unknown>;
  if (obj.year !== expectedYear) {
    throw new Error(
      `Holiday payload year mismatch: expected ${expectedYear}, got ${String(obj.year)}`
    );
  }
  if (!Array.isArray(obj.days)) {
    throw new Error(`Invalid holiday payload for ${expectedYear}: days must be an array`);
  }

  const map = new Map<string, boolean>();
  const prefix = `${expectedYear}-`;
  for (const item of obj.days) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.date !== "string" || typeof entry.isOffDay !== "boolean") continue;
    const date = entry.date.trim();
    if (!date.startsWith(prefix)) continue;
    try {
      parseYearMonthDay(date);
    } catch {
      continue;
    }
    map.set(date, entry.isOffDay);
  }
  return map;
}

function mapsEqual(a: Map<string, boolean> | undefined, b: Map<string, boolean>): boolean {
  if (!a) return false;
  if (a.size !== b.size) return false;
  for (const [key, val] of a) {
    if (b.get(key) !== val) return false;
  }
  return true;
}

/**
 * China statutory workday calendar backed by `holiday-cn` yearly JSON files
 * cached locally under `<cacheDir>/<year>.json`.
 *
 * Lookup methods (`isWorkday`, `isWorkdayAt`, `previousWorkday`) are strictly
 * synchronous and read-only; network refreshes only happen via `ensureYear(s)`.
 */
export class CnWorkdayCalendar {
  private readonly cacheDir: string;
  private readonly fetchFn: (url: string, init?: RequestInit) => Promise<Response>;
  private readonly clock: () => number;
  private readonly refreshIntervalMs: number;
  private readonly retryBackoffMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly urlsForYear: (year: number) => readonly string[];
  private readonly onUpdated?: (years: readonly number[]) => void;
  private readonly logger: WorkdayCalendarLogger;

  private readonly diskChecked = new Set<number>();
  private readonly yearMaps = new Map<number, Map<string, boolean>>();
  private readonly fileMtimes = new Map<number, number>();
  private readonly failedAt = new Map<number, number>();
  private readonly inFlight = new Map<number, Promise<boolean>>();

  constructor(options: CnWorkdayCalendarOptions = {}) {
    this.cacheDir = options.cacheDir ?? DEFAULT_CACHE_DIR;
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.clock = options.clock ?? (() => Date.now());
    this.refreshIntervalMs = options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;
    this.retryBackoffMs = options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    this.urlsForYear = options.urlsForYear ?? defaultUrlsForYear;
    this.onUpdated = options.onUpdated;
    this.logger = options.logger ?? console;
  }

  private filePathForYear(year: number): string {
    return join(this.cacheDir, `${year}.json`);
  }

  private loadFromDiskIfNeeded(year: number): void {
    if (this.diskChecked.has(year)) return;
    this.diskChecked.add(year);

    const filePath = this.filePathForYear(year);
    if (!existsSync(filePath)) return;

    try {
      const content = readFileSync(filePath, "utf8");
      const parsed = JSON.parse(content) as unknown;
      const map = parseHolidayYearPayload(parsed, year);
      const stat = statSync(filePath);
      this.yearMaps.set(year, map);
      this.fileMtimes.set(year, stat.mtimeMs);
    } catch (err) {
      this.logger.warn(
        `[WorkdayCalendar] failed to read cached holiday file ${filePath}:`,
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  hasYearData(year: number): boolean {
    this.loadFromDiskIfNeeded(year);
    return this.yearMaps.has(year);
  }

  isWorkday(dateStr: string): boolean {
    const { year } = parseYearMonthDay(dateStr);
    this.loadFromDiskIfNeeded(year);
    const yearMap = this.yearMaps.get(year);
    const isOffDay = yearMap?.get(dateStr.trim());
    if (isOffDay !== undefined) {
      return !isOffDay;
    }
    return isStandardWeekday(dateStr);
  }

  isWorkdayAt(timestamp: number, timeZone: string): boolean {
    return this.isWorkday(formatDateInTimeZone(timestamp, timeZone));
  }

  previousWorkday(dateStr: string, maxLookbackDays = 60): string {
    const { year, month, day } = parseYearMonthDay(dateStr);
    const cursor = new Date(Date.UTC(year, month - 1, day));
    for (let i = 0; i < maxLookbackDays; i++) {
      cursor.setUTCDate(cursor.getUTCDate() - 1);
      const candidate = formatUtcDate(cursor);
      if (this.isWorkday(candidate)) {
        return candidate;
      }
    }
    throw new Error(`No workday found within ${maxLookbackDays} days before ${dateStr}`);
  }

  async ensureYear(year: number, options: { force?: boolean } = {}): Promise<boolean> {
    this.loadFromDiskIfNeeded(year);
    const now = this.clock();

    if (!options.force) {
      const lastFail = this.failedAt.get(year);
      if (lastFail !== undefined && now - lastFail < this.retryBackoffMs) {
        return false;
      }
      const mtime = this.fileMtimes.get(year);
      if (this.yearMaps.has(year) && mtime !== undefined && now - mtime < this.refreshIntervalMs) {
        return false;
      }
    }

    const existing = this.inFlight.get(year);
    if (existing) {
      return existing;
    }

    const task = this.fetchAndPersistYear(year, now).finally(() => {
      this.inFlight.delete(year);
    });
    this.inFlight.set(year, task);
    return task;
  }

  async ensureYears(years: readonly number[], options: { force?: boolean } = {}): Promise<boolean> {
    const uniqueYears = Array.from(new Set(years));
    const updatedYears: number[] = [];
    for (const year of uniqueYears) {
      const updated = await this.ensureYear(year, options);
      if (updated) {
        updatedYears.push(year);
      }
    }
    if (updatedYears.length > 0) {
      this.onUpdated?.(updatedYears);
      return true;
    }
    return false;
  }

  private async fetchAndPersistYear(year: number, now: number): Promise<boolean> {
    const urls = this.urlsForYear(year);
    let lastError: string | undefined;

    for (const url of urls) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.fetchTimeoutMs);
      try {
        const res = await this.fetchFn(url, { signal: controller.signal });
        if (!res.ok) {
          lastError = `HTTP ${res.status} from ${url}`;
          continue;
        }
        const rawText = await res.text();
        const parsed = JSON.parse(rawText) as unknown;
        const nextMap = parseHolidayYearPayload(parsed, year);

        mkdirSync(this.cacheDir, { recursive: true });
        const targetPath = this.filePathForYear(year);
        const tmpPath = `${targetPath}.${process.pid}.${now}.tmp`;
        writeFileSync(tmpPath, rawText, "utf8");
        renameSync(tmpPath, targetPath);

        const prevMap = this.yearMaps.get(year);
        const changed = !mapsEqual(prevMap, nextMap);
        this.yearMaps.set(year, nextMap);
        this.fileMtimes.set(year, now);
        this.failedAt.delete(year);

        if (changed) {
          this.logger.log(
            `[WorkdayCalendar] cached ${nextMap.size} holiday/makeup entries for ${year}`
          );
        }
        return changed;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      } finally {
        clearTimeout(timer);
      }
    }

    this.failedAt.set(year, now);
    this.logger.warn(
      `[WorkdayCalendar] failed to fetch holiday data for ${year}: ${lastError ?? "unknown error"}`
    );
    return false;
  }
}
