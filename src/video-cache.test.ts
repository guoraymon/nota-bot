import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VideoCache } from "./video-cache";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nota-vid-cache-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("VideoCache", () => {
  test("deduplicates by SHA-256, isolates sessions, and returns latest video when videoId is omitted", () => {
    const dir = makeTempDir();
    let now = 1_000;
    const cache = new VideoCache({ dir, ttlMs: 10_000, maxEntries: 5, nowProvider: () => now });

    const bytesA = new Uint8Array([1, 2, 3, 4]);
    const bytesB = new Uint8Array([5, 6, 7, 8]);

    const first = cache.put({
      bytes: bytesA,
      ext: ".mp4",
      durationSec: 12,
      width: 640,
      height: 360,
      sessionId: "s1",
    });
    expect(existsSync(first.filePath)).toBe(true);

    now = 2_000;
    // Same video sent in another session reuses the same videoId and filePath
    const shared = cache.put({
      bytes: bytesA,
      ext: ".mp4",
      durationSec: 12,
      width: 640,
      height: 360,
      sessionId: "s2",
    });
    expect(shared.videoId).toBe(first.videoId);
    expect(shared.filePath).toBe(first.filePath);

    now = 3_000;
    const second = cache.put({
      bytes: bytesB,
      ext: ".mov",
      durationSec: 20,
      width: 1080,
      height: 1920,
      sessionId: "s1",
    });

    // Session isolation
    expect(cache.getForSession("s3", first.videoId)).toBeUndefined();
    expect(cache.getForSession("s2", second.videoId)).toBeUndefined();
    // Latest video when videoId is omitted (before touching first)
    expect(cache.getForSession("s1")?.videoId).toBe(second.videoId);
    expect(cache.getForSession("s2", first.videoId)?.videoId).toBe(first.videoId);
    expect(cache.getForSession("s2")?.videoId).toBe(first.videoId);
  });

  test("reloads persisted index, expires old entries by TTL, and evicts LRU over maxEntries", () => {
    const dir = makeTempDir();
    let now = 10_000;
    const cache1 = new VideoCache({ dir, ttlMs: 5_000, maxEntries: 2, nowProvider: () => now });

    const e1 = cache1.put({
      bytes: new Uint8Array([10]),
      ext: ".mp4",
      durationSec: 5,
      width: 320,
      height: 180,
      sessionId: "s1",
    });
    now = 11_000;
    const e2 = cache1.put({
      bytes: new Uint8Array([20]),
      ext: ".mp4",
      durationSec: 6,
      width: 320,
      height: 180,
      sessionId: "s1",
    });
    // Reload from disk in a fresh instance and access e1 later than e2
    now = 11_500;
    const cache2 = new VideoCache({ dir, ttlMs: 5_000, maxEntries: 2, nowProvider: () => now });
    expect(cache2.getForSession("s1", e1.videoId)?.videoId).toBe(e1.videoId);

    // e1 was just accessed, so inserting e3 should evict e2 (oldest accessed)
    now = 12_000;
    const e3 = cache2.put({
      bytes: new Uint8Array([30]),
      ext: ".mp4",
      durationSec: 7,
      width: 320,
      height: 180,
      sessionId: "s1",
    });
    expect(existsSync(e2.filePath)).toBe(false);
    expect(existsSync(e1.filePath)).toBe(true);
    expect(existsSync(e3.filePath)).toBe(true);

    // Advance past TTL -> all expire and files are deleted
    now = 20_000;
    expect(cache2.getForSession("s1")).toBeUndefined();
    expect(existsSync(e1.filePath)).toBe(false);
    expect(existsSync(e3.filePath)).toBe(false);
  });
});
