import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";

export const MEDIA_DIR = join(tmpdir(), "nota-bot-media");

export const STORYBOARD_MAX_COMPOSITE_SIDE = 1920;
export const STORYBOARD_PADDING = 6;
export const STORYBOARD_MARGIN = 6;
export const STORYBOARD_BORDER_COLOR = "0xD1D5DB";

export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
export const MAX_VIDEO_DURATION_SEC = 180;
export const VIDEO_FETCH_TIMEOUT_MS = 30_000;

const STORYBOARD_SUFFIX_RE = /-storyboard-(\d+)x(\d+)-(\d+)f(?=\.[^.]+$)/;
const VIDEO_STORYBOARD_SUFFIX_RE = /-vstoryboard-(\d+)x(\d+)-(\d+)f-(\d+)s-(\d+)s(?=\.[^.]+$)/;
export const VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".mkv", ".avi", ".flv", ".m4v"]);

export type ImageFormat = "jpeg" | "png" | "apng" | "gif" | "webp" | "bmp" | "unknown";

export interface StoryboardInfo {
  readonly kind?: "animation" | "video";
  readonly cols: number;
  readonly rows: number;
  readonly frames: number;
  readonly startSec?: number;
  readonly endSec?: number;
}

export interface StoryboardLayout {
  readonly cols: number;
  readonly rows: number;
  readonly frameIndices: readonly number[];
  readonly tileWidth: number;
  readonly tileHeight: number;
}

export type VideoFormat = "mp4" | "mov" | "webm" | "mkv" | "avi" | "flv" | "unknown";

export interface VideoStoryboardSegment {
  readonly startSec: number;
  readonly endSec: number;
  readonly timestamps: readonly number[];
  readonly cols: number;
  readonly rows: number;
  readonly tileWidth: number;
  readonly tileHeight: number;
}

export interface NormalizedVideoResult {
  readonly imagePaths: string[];
  readonly durationSec: number;
  readonly subtitleText?: string;
  readonly videoId?: string;
}

export interface ExtractedVideoFrame {
  readonly path: string;
  readonly timestampSec: number;
}

export interface ProbedVideoMetadata {
  readonly durationSec: number;
  readonly width: number;
  readonly height: number;
  readonly hasVideo: boolean;
  readonly hasTextSubtitle: boolean;
}

export interface CandidateTimestamp {
  readonly time: number;
  readonly isScene: boolean;
}

export class VideoLimitError extends Error {
  readonly reason: "size" | "duration";

  constructor(reason: "size" | "duration", message: string) {
    super(message);
    this.name = "VideoLimitError";
    this.reason = reason;
  }
}

export function getFileExtension(nameOrUrl?: string): string {
  if (!nameOrUrl) return "";
  try {
    const pathname =
      nameOrUrl.startsWith("http://") || nameOrUrl.startsWith("https://")
        ? new URL(nameOrUrl).pathname
        : nameOrUrl;
    return extname(pathname).toLowerCase();
  } catch {
    return extname(nameOrUrl).toLowerCase();
  }
}

export function startsWithAscii(bytes: Uint8Array, offset: number, ascii: string): boolean {
  if (offset + ascii.length > bytes.length) return false;
  for (let i = 0; i < ascii.length; i++) {
    if (bytes[offset + i] !== ascii.charCodeAt(i)) return false;
  }
  return true;
}

export function isVideoExtension(nameOrUrl?: string): boolean {
  return VIDEO_EXTS.has(getFileExtension(nameOrUrl));
}

export function formatClockTime(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(whole / 3600);
  const minutes = String(Math.floor((whole % 3600) / 60)).padStart(2, "0");
  const rest = String(whole % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${minutes}:${rest}` : `${minutes}:${rest}`;
}

export function formatStoryboardTag(info: StoryboardInfo): string {
  if (info.kind === "video") {
    const start = Math.max(0, Math.round(info.startSec ?? 0));
    const end = Math.max(start, Math.round(info.endSec ?? start));
    return `-vstoryboard-${info.cols}x${info.rows}-${info.frames}f-${start}s-${end}s`;
  }
  return `-storyboard-${info.cols}x${info.rows}-${info.frames}f`;
}

export function parseStoryboardInfo(filePath: string): StoryboardInfo | undefined {
  const name = basename(filePath);
  const videoMatch = VIDEO_STORYBOARD_SUFFIX_RE.exec(name);
  if (videoMatch) {
    const cols = Number(videoMatch[1]);
    const rows = Number(videoMatch[2]);
    const frames = Number(videoMatch[3]);
    const startSec = Number(videoMatch[4]);
    const endSec = Number(videoMatch[5]);
    if (
      !Number.isInteger(cols) ||
      !Number.isInteger(rows) ||
      !Number.isInteger(frames) ||
      !Number.isInteger(startSec) ||
      !Number.isInteger(endSec) ||
      cols <= 0 ||
      rows <= 0 ||
      frames <= 0 ||
      endSec < startSec
    ) {
      return undefined;
    }
    return { kind: "video", cols, rows, frames, startSec, endSec };
  }

  const match = STORYBOARD_SUFFIX_RE.exec(name);
  if (!match) return undefined;
  const cols = Number(match[1]);
  const rows = Number(match[2]);
  const frames = Number(match[3]);
  if (
    !Number.isInteger(cols) ||
    !Number.isInteger(rows) ||
    !Number.isInteger(frames) ||
    cols <= 0 ||
    rows <= 0 ||
    frames <= 0
  ) {
    return undefined;
  }
  return { cols, rows, frames };
}

export function sampleFrameIndices(totalFrames: number, targetCount: number): number[] {
  const total = Math.floor(totalFrames);
  const count = Math.min(total, Math.floor(targetCount));
  if (total <= 0 || count <= 0) return [];
  if (count === 1) return [0];

  const indices: number[] = [];
  for (let i = 0; i < count; i++) {
    indices.push(Math.round((i * (total - 1)) / (count - 1)));
  }
  return indices;
}

export function planStoryboardLayout(
  frameCount: number,
  width: number,
  height: number
): StoryboardLayout | undefined {
  if (frameCount < 2 || width <= 0 || height <= 0) {
    return undefined;
  }

  const ratio = width / height;
  let cols: number;
  let rows: number;
  let targetCount: number;

  if (frameCount === 2) {
    [cols, rows] = ratio > 1.3 ? [1, 2] : [2, 1];
    targetCount = 2;
  } else if (frameCount === 3) {
    [cols, rows] = ratio > 1.5 ? [1, 3] : [3, 1];
    targetCount = 3;
  } else if (frameCount === 4) {
    [cols, rows] = [2, 2];
    targetCount = 4;
  } else if (frameCount <= 6) {
    [cols, rows] = ratio > 1.2 ? [2, 3] : [3, 2];
    targetCount = frameCount;
  } else if (ratio < 0.8) {
    cols = 4;
    rows = 2;
    targetCount = Math.min(frameCount, 8);
  } else if (ratio > 1.25) {
    cols = 2;
    rows = 4;
    targetCount = Math.min(frameCount, 8);
  } else {
    cols = 3;
    rows = 3;
    targetCount = Math.min(frameCount, 9);
  }

  const frameIndices = sampleFrameIndices(frameCount, targetCount);
  if (frameIndices.length < 2) {
    return undefined;
  }

  const availableW =
    STORYBOARD_MAX_COMPOSITE_SIDE - 2 * STORYBOARD_MARGIN - (cols - 1) * STORYBOARD_PADDING;
  const availableH =
    STORYBOARD_MAX_COMPOSITE_SIDE - 2 * STORYBOARD_MARGIN - (rows - 1) * STORYBOARD_PADDING;
  const maxTileW = Math.max(1, Math.floor(availableW / cols));
  const maxTileH = Math.max(1, Math.floor(availableH / rows));
  const scale = Math.min(1, maxTileW / width, maxTileH / height);
  const tileWidth = Math.max(1, Math.floor(width * scale));
  const tileHeight = Math.max(1, Math.floor(height * scale));

  return { cols, rows, frameIndices, tileWidth, tileHeight };
}
