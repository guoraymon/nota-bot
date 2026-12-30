import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MEDIA_DIR } from "./image-normalize";

export const DEFAULT_VIDEO_CACHE_DIR = join(MEDIA_DIR, "video-cache");
export const DEFAULT_VIDEO_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_VIDEO_CACHE_MAX_ENTRIES = 30;

export interface CachedVideoEntry {
  readonly videoId: string;
  readonly filePath: string;
  readonly ext: string;
  readonly durationSec: number;
  readonly width: number;
  readonly height: number;
  readonly createdAt: number;
  readonly lastAccessedAt: number;
  readonly sessionIds: readonly string[];
}

export interface VideoCacheOptions {
  dir?: string;
  ttlMs?: number;
  maxEntries?: number;
  nowProvider?: () => number;
}

export interface PutVideoCacheInput {
  bytes: Uint8Array;
  ext: string;
  durationSec: number;
  width: number;
  height: number;
  sessionId: string;
}

function sanitizeExt(raw: string): string {
  return /^\.[a-zA-Z0-9]{1,8}$/.test(raw) ? raw.toLowerCase() : ".mp4";
}

export class VideoCache {
  readonly dir: string;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CachedVideoEntry>();

  constructor(options: VideoCacheOptions = {}) {
    this.dir = options.dir ?? DEFAULT_VIDEO_CACHE_DIR;
    this.ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_VIDEO_CACHE_TTL_MS);
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_VIDEO_CACHE_MAX_ENTRIES);
    this.now = options.nowProvider ?? (() => Date.now());
    this.loadIndex();
    this.prune();
  }

  private get indexPath(): string {
    return join(this.dir, "index.json");
  }

  private loadIndex(): void {
    const filePath = this.indexPath;
    if (!existsSync(filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, Partial<CachedVideoEntry>>;
      for (const [key, raw] of Object.entries(parsed)) {
        if (
          !raw ||
          typeof raw.videoId !== "string" ||
          typeof raw.filePath !== "string" ||
          typeof raw.ext !== "string" ||
          typeof raw.durationSec !== "number" ||
          typeof raw.width !== "number" ||
          typeof raw.height !== "number" ||
          typeof raw.createdAt !== "number" ||
          typeof raw.lastAccessedAt !== "number" ||
          !Array.isArray(raw.sessionIds)
        ) {
          continue;
        }
        if (!existsSync(raw.filePath)) continue;
        const sessionIds = raw.sessionIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
        this.entries.set(key, {
          videoId: raw.videoId,
          filePath: raw.filePath,
          ext: raw.ext,
          durationSec: raw.durationSec,
          width: raw.width,
          height: raw.height,
          createdAt: raw.createdAt,
          lastAccessedAt: raw.lastAccessedAt,
          sessionIds,
        });
      }
    } catch {
      // ignore corrupted index
    }
  }

  private saveIndex(): void {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(
      this.indexPath,
      JSON.stringify(Object.fromEntries(this.entries), null, 2) + "\n",
      "utf8"
    );
  }

  put(input: PutVideoCacheInput): CachedVideoEntry {
    const sessionId = input.sessionId.trim();
    if (!sessionId) {
      throw new Error("VideoCache.put requires a non-empty sessionId");
    }
    mkdirSync(this.dir, { recursive: true });

    const videoId = createHash("sha256").update(input.bytes).digest("hex").slice(0, 12);
    const ext = sanitizeExt(input.ext);
    const now = this.now();
    const existing = this.entries.get(videoId);

    if (existing && existsSync(existing.filePath)) {
      const sessionIds = existing.sessionIds.includes(sessionId)
        ? existing.sessionIds
        : [...existing.sessionIds, sessionId];
      const updated: CachedVideoEntry = {
        ...existing,
        durationSec: input.durationSec,
        width: input.width,
        height: input.height,
        lastAccessedAt: now,
        sessionIds,
      };
      this.entries.set(videoId, updated);
      this.prune();
      this.saveIndex();
      return updated;
    }

    const filePath = join(this.dir, `${videoId}${ext}`);
    writeFileSync(filePath, input.bytes);
    const entry: CachedVideoEntry = {
      videoId,
      filePath,
      ext,
      durationSec: input.durationSec,
      width: input.width,
      height: input.height,
      createdAt: now,
      lastAccessedAt: now,
      sessionIds: [sessionId],
    };
    this.entries.set(videoId, entry);
    this.prune();
    this.saveIndex();
    return entry;
  }

  getForSession(sessionId: string, videoId?: string): CachedVideoEntry | undefined {
    const removed = this.prune();
    if (removed > 0) {
      this.saveIndex();
    }

    const trimmedSession = sessionId.trim();
    if (!trimmedSession) return undefined;

    const trimmedVideoId = videoId?.trim();
    let candidate: CachedVideoEntry | undefined;

    if (trimmedVideoId) {
      const entry = this.entries.get(trimmedVideoId);
      if (entry && entry.sessionIds.includes(trimmedSession) && existsSync(entry.filePath)) {
        candidate = entry;
      }
    } else {
      for (const entry of this.entries.values()) {
        if (!entry.sessionIds.includes(trimmedSession) || !existsSync(entry.filePath)) {
          continue;
        }
        if (!candidate || entry.lastAccessedAt > candidate.lastAccessedAt) {
          candidate = entry;
        }
      }
    }

    if (!candidate) return undefined;
    const touched: CachedVideoEntry = {
      ...candidate,
      lastAccessedAt: this.now(),
    };
    this.entries.set(candidate.videoId, touched);
    this.saveIndex();
    return touched;
  }

  prune(): number {
    const now = this.now();
    let removed = 0;

    for (const [id, entry] of this.entries) {
      const expired = now - entry.lastAccessedAt > this.ttlMs;
      const missing = !existsSync(entry.filePath);
      if (expired || missing) {
        this.entries.delete(id);
        rmSync(entry.filePath, { force: true });
        removed++;
      }
    }

    if (this.entries.size > this.maxEntries) {
      const sorted = Array.from(this.entries.values()).sort(
        (a, b) => a.lastAccessedAt - b.lastAccessedAt
      );
      const excess = sorted.length - this.maxEntries;
      for (let i = 0; i < excess; i++) {
        const victim = sorted[i]!;
        this.entries.delete(victim.videoId);
        rmSync(victim.filePath, { force: true });
        removed++;
      }
    }

    return removed;
  }
}
