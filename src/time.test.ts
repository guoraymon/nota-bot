import { describe, expect, it } from "bun:test";
import { formatCurrentTimeLine, formatLocalDateTime, formatTimestampPrefix } from "./time";

describe("time formatting", () => {
  it("formats local date, Chinese weekday, and 24-hour minute in target timezone", () => {
    const wed = new Date("2026-12-30T07:38:45.000Z");
    expect(formatLocalDateTime(wed, "Asia/Shanghai")).toBe("2026-12-30 周三 15:38");
    expect(formatTimestampPrefix(wed, "Asia/Shanghai")).toBe("[2026-12-30 周三 15:38]");
    expect(formatCurrentTimeLine(wed, "Asia/Shanghai")).toBe(
      "[当前时间: 2026-12-30 周三 15:38 Asia/Shanghai]"
    );
  });

  it("normalizes midnight hour to 00 and handles Sunday", () => {
    const midnightSun = new Date("2026-12-26T16:05:00.000Z");
    expect(formatLocalDateTime(midnightSun, "Asia/Shanghai")).toBe("2026-12-27 周日 00:05");
  });
});
