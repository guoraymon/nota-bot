import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import {
  formatClockTime,
  formatStoryboardTag,
  MEDIA_DIR,
  planStoryboardLayout,
  resolveFfprobeBin,
  STORYBOARD_BORDER_COLOR,
  STORYBOARD_MARGIN,
  STORYBOARD_MAX_COMPOSITE_SIDE,
  STORYBOARD_PADDING,
} from "./image-normalize";
import type { VideoCache } from "./video-cache";

export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
export const MAX_VIDEO_DURATION_SEC = 180;
export const VIDEO_FETCH_TIMEOUT_MS = 30_000;
const VIDEO_PROCESS_TIMEOUT_MS = 30_000;
const VIDEO_SUBTITLE_MAX_CHARS = 4_000;
const SMART_DETECT_MIN_DURATION_SEC = 6;
const SCENE_DETECT_FPS = 4;
const SCENE_THRESHOLD = 0.18;
const MIN_CANDIDATE_GAP_SEC = 0.8;
const THUMB_SIZE = 32;
const THUMB_BYTES = THUMB_SIZE * THUMB_SIZE;
const DEDUP_PIXEL_DIFF_THRESHOLD = 5.0;
const MAX_THUMB_CANDIDATES = 32;
const ZOOM_FRAME_MAX_SIDE = 1280;
const ZOOM_FRAME_MIN_COUNT = 1;
const ZOOM_FRAME_MAX_COUNT = 4;
const ZOOM_FRAME_DEFAULT_COUNT = 2;
const VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".mkv", ".avi", ".flv", ".m4v"]);
const TEXT_SUBTITLE_CODECS = new Set([
  "subrip",
  "srt",
  "ass",
  "ssa",
  "mov_text",
  "webvtt",
  "text",
]);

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

export interface SaveNormalizedVideoOptions {
  contentType?: string | null;
  url?: string;
  filename?: string;
  dir?: string;
  ffmpegBin?: string | null;
  ffprobeBin?: string | null;
  maxBytes?: number;
  maxDurationSec?: number;
  sourceLabel?: string;
  videoCache?: VideoCache;
  sessionId?: string;
}

export interface ExtractedVideoFrame {
  readonly path: string;
  readonly timestampSec: number;
}

export interface ExtractZoomFramesOptions {
  startSec: number;
  endSec: number;
  count?: number;
  durationSec?: number;
  dir?: string;
  ffmpegBin?: string | null;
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

function getFileExtension(nameOrUrl?: string): string {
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

export function isVideoExtension(nameOrUrl?: string): boolean {
  return VIDEO_EXTS.has(getFileExtension(nameOrUrl));
}

function startsWithAscii(bytes: Uint8Array, offset: number, ascii: string): boolean {
  if (offset + ascii.length > bytes.length) return false;
  for (let i = 0; i < ascii.length; i++) {
    if (bytes[offset + i] !== ascii.charCodeAt(i)) return false;
  }
  return true;
}

function containsAscii(bytes: Uint8Array, limit: number, ascii: string): boolean {
  const end = Math.min(bytes.length, limit) - ascii.length;
  for (let offset = 0; offset <= end; offset++) {
    if (startsWithAscii(bytes, offset, ascii)) return true;
  }
  return false;
}

export function detectVideoFormat(bytes: Uint8Array): VideoFormat {
  if (bytes.length >= 12 && startsWithAscii(bytes, 4, "ftyp")) {
    return startsWithAscii(bytes, 8, "qt  ") ? "mov" : "mp4";
  }
  if (
    bytes.length >= 8 &&
    (startsWithAscii(bytes, 4, "moov") ||
      startsWithAscii(bytes, 4, "wide") ||
      startsWithAscii(bytes, 4, "mdat"))
  ) {
    return "mov";
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    return containsAscii(bytes, 64, "webm") ? "webm" : "mkv";
  }
  if (bytes.length >= 12 && startsWithAscii(bytes, 0, "RIFF") && startsWithAscii(bytes, 8, "AVI ")) {
    return "avi";
  }
  if (bytes.length >= 3 && startsWithAscii(bytes, 0, "FLV")) {
    return "flv";
  }
  return "unknown";
}

function extForVideoFormat(
  format: VideoFormat,
  contentType?: string | null,
  filename?: string,
  url?: string
): string {
  switch (format) {
    case "mp4":
      return ".mp4";
    case "mov":
      return ".mov";
    case "webm":
      return ".webm";
    case "mkv":
      return ".mkv";
    case "avi":
      return ".avi";
    case "flv":
      return ".flv";
    default: {
      const ct = (contentType ?? "").toLowerCase();
      if (ct.includes("quicktime") || ct.includes("mov")) return ".mov";
      if (ct.includes("webm")) return ".webm";
      if (ct.includes("matroska") || ct.includes("mkv")) return ".mkv";
      if (ct.includes("avi")) return ".avi";
      if (ct.includes("flv")) return ".flv";
      const fileExt = getFileExtension(filename);
      if (VIDEO_EXTS.has(fileExt)) return fileExt;
      const urlExt = getFileExtension(url);
      if (VIDEO_EXTS.has(urlExt)) return urlExt;
      return ".mp4";
    }
  }
}

function parseSrtTimestamp(raw: string): number {
  const parts = raw.trim().split(" ")[0]?.replace(",", ".").split(":");
  if (!parts || parts.length !== 3) return 0;
  const hours = Number(parts[0]);
  const minutes = Number(parts[1]);
  const seconds = Number(parts[2]);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) {
    return 0;
  }
  return Math.max(0, hours * 3600 + minutes * 60 + seconds);
}

export function parseSrtToCompactText(
  srt: string,
  maxChars = VIDEO_SUBTITLE_MAX_CHARS
): string | undefined {
  const normalized = srt.replace(/\r/g, "").trim();
  if (!normalized) return undefined;

  const lines: string[] = [];
  let lastText = "";

  for (const block of normalized.split(/\n{2,}/)) {
    const rawLines = block.trim().split("\n");
    const timingIdx = rawLines.findIndex((line) => line.includes("-->"));
    if (timingIdx < 0) continue;
    const startRaw = rawLines[timingIdx]!.split("-->")[0] ?? "";
    const text = rawLines
      .slice(timingIdx + 1)
      .join(" ")
      .replace(/<[^>]+>|\{\\[^}]*\}/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!text || text === lastText) continue;
    lastText = text;
    lines.push(`[${formatClockTime(parseSrtTimestamp(startRaw))}] ${text}`);
  }

  if (lines.length === 0) return undefined;
  const full = lines.join("\n");
  if (full.length <= maxChars) return full;
  const suffix = "…（字幕较长已截断）";
  return `${full.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`;
}

export function planVideoStoryboards(
  durationSec: number,
  width: number,
  height: number
): VideoStoryboardSegment[] {
  if (width <= 0 || height <= 0) {
    return [];
  }

  if (durationSec <= 0) {
    const scale = Math.min(1, STORYBOARD_MAX_COMPOSITE_SIDE / width, STORYBOARD_MAX_COMPOSITE_SIDE / height);
    return [
      {
        startSec: 0,
        endSec: 0,
        timestamps: [0],
        cols: 1,
        rows: 1,
        tileWidth: Math.max(1, Math.floor(width * scale)),
        tileHeight: Math.max(1, Math.floor(height * scale)),
      },
    ];
  }

  const sheetCount = durationSec <= 30 ? 1 : durationSec <= 90 ? 2 : 3;
  const safeEnd = Math.max(0, durationSec - Math.min(0.35, durationSec * 0.1));
  const ratio = width / height;
  const maxFramesPerSheet = ratio < 0.8 || ratio > 1.25 ? 8 : 9;
  const segments: VideoStoryboardSegment[] = [];

  for (let s = 0; s < sheetCount; s++) {
    const segStart = (s * durationSec) / sheetCount;
    const segEnd = ((s + 1) * durationSec) / sheetCount;
    const segDuration = segEnd - segStart;

    const minFrames = sheetCount === 1 && durationSec < 0.5 ? 1 : 2;
    const targetFrames = Math.max(minFrames, Math.min(maxFramesPerSheet, Math.ceil(segDuration * 1.5)));

    let cols = 1;
    let rows = 1;
    let tileWidth: number;
    let tileHeight: number;
    let frameCount = 1;

    if (targetFrames >= 2) {
      const layout = planStoryboardLayout(targetFrames, width, height);
      if (layout) {
        cols = layout.cols;
        rows = layout.rows;
        tileWidth = layout.tileWidth;
        tileHeight = layout.tileHeight;
        frameCount = layout.frameIndices.length;
      } else {
        const scale = Math.min(1, STORYBOARD_MAX_COMPOSITE_SIDE / width, STORYBOARD_MAX_COMPOSITE_SIDE / height);
        tileWidth = Math.max(1, Math.floor(width * scale));
        tileHeight = Math.max(1, Math.floor(height * scale));
      }
    } else {
      const scale = Math.min(1, STORYBOARD_MAX_COMPOSITE_SIDE / width, STORYBOARD_MAX_COMPOSITE_SIDE / height);
      tileWidth = Math.max(1, Math.floor(width * scale));
      tileHeight = Math.max(1, Math.floor(height * scale));
    }

    const spanStart =
      sheetCount > 1 && s > 0 ? Math.min(safeEnd, segStart + segDuration / (frameCount * 2)) : segStart;
    const spanEnd =
      sheetCount > 1 && s < sheetCount - 1
        ? Math.min(safeEnd, segEnd - segDuration / (frameCount * 2))
        : Math.min(segEnd, safeEnd);

    const effectiveStart = Math.max(0, Math.min(spanStart, safeEnd));
    const effectiveEnd = Math.max(effectiveStart, Math.min(spanEnd, safeEnd));

    const timestamps: number[] = [];
    if (frameCount === 1) {
      timestamps.push(Number(effectiveStart.toFixed(3)));
    } else {
      for (let i = 0; i < frameCount; i++) {
        const t = effectiveStart + (i * (effectiveEnd - effectiveStart)) / (frameCount - 1);
        timestamps.push(Number(t.toFixed(3)));
      }
    }

    segments.push({
      startSec: segStart,
      endSec: segEnd,
      timestamps,
      cols,
      rows,
      tileWidth,
      tileHeight,
    });
  }

  return segments;
}

function spreadItems<T>(items: readonly T[], count: number): T[] {
  if (count <= 0 || items.length === 0) return [];
  if (items.length <= count) return [...items];
  if (count === 1) return [items[0]!];
  const out: T[] = [];
  for (let i = 0; i < count; i++) {
    const idx = Math.round((i * (items.length - 1)) / (count - 1));
    out.push(items[idx]!);
  }
  return out;
}

function capCandidates(
  items: readonly CandidateTimestamp[],
  maxCount: number,
  preserveEndpoints = false
): CandidateTimestamp[] {
  if (items.length <= maxCount) return [...items];
  if (maxCount <= 0) return [];
  if (maxCount === 1) return [items[0]!];

  const first = preserveEndpoints ? items[0]! : undefined;
  const last = preserveEndpoints && items.length > 1 ? items[items.length - 1]! : undefined;
  const pool = preserveEndpoints ? items.slice(1, -1) : items;
  const budget = preserveEndpoints ? Math.max(0, maxCount - (last ? 2 : 1)) : maxCount;

  const scenes = pool.filter((c) => c.isScene);
  const nonScenes = pool.filter((c) => !c.isScene);

  let chosen: CandidateTimestamp[];
  if (scenes.length >= budget) {
    chosen = spreadItems(scenes, budget);
  } else {
    chosen = [...scenes, ...spreadItems(nonScenes, budget - scenes.length)];
  }

  const combined = [...(first ? [first] : []), ...chosen, ...(last ? [last] : [])];
  combined.sort((a, b) => a.time - b.time);
  return combined;
}

export function selectCandidateTimestamps(
  durationSec: number,
  scenes: readonly number[],
  maxFinalFrames: number
): CandidateTimestamp[] {
  const safeEnd = Math.max(0, durationSec - Math.min(0.35, durationSec * 0.1));
  const baseCount = Math.max(2, maxFinalFrames);
  const points: CandidateTimestamp[] = [];

  for (let i = 0; i < baseCount; i++) {
    const t = baseCount === 1 ? 0 : (i * safeEnd) / (baseCount - 1);
    points.push({ time: Number(t.toFixed(3)), isScene: false });
  }
  for (const s of scenes) {
    if (Number.isFinite(s) && s > 0 && s < safeEnd) {
      points.push({ time: Number(s.toFixed(3)), isScene: true });
    }
  }
  points.sort((a, b) => a.time - b.time || Number(b.isScene) - Number(a.isScene));

  const merged: CandidateTimestamp[] = [];
  for (const pt of points) {
    const prev = merged[merged.length - 1];
    if (prev && pt.time - prev.time < MIN_CANDIDATE_GAP_SEC) {
      const prevIsStart = prev.time === 0;
      const ptIsEnd = pt.time === Number(safeEnd.toFixed(3));
      if (ptIsEnd) {
        merged[merged.length - 1] = { time: pt.time, isScene: prev.isScene || pt.isScene };
      } else if (prevIsStart) {
        merged[merged.length - 1] = { time: prev.time, isScene: prev.isScene || pt.isScene };
      } else if (pt.isScene && !prev.isScene) {
        merged[merged.length - 1] = { time: pt.time, isScene: true };
      } else {
        merged[merged.length - 1] = { time: prev.time, isScene: prev.isScene || pt.isScene };
      }
      continue;
    }
    merged.push(pt);
  }

  const maxPool = Math.min(MAX_THUMB_CANDIDATES, Math.max(maxFinalFrames * 2, maxFinalFrames));
  return capCandidates(merged, maxPool, true);
}

export function meanGrayPixelDiff(buf: Uint8Array, indexA: number, indexB: number): number {
  const offsetA = indexA * THUMB_BYTES;
  const offsetB = indexB * THUMB_BYTES;
  if (offsetA < 0 || offsetB < 0 || offsetA + THUMB_BYTES > buf.byteLength || offsetB + THUMB_BYTES > buf.byteLength) {
    return Number.POSITIVE_INFINITY;
  }
  let total = 0;
  for (let i = 0; i < THUMB_BYTES; i++) {
    total += Math.abs(buf[offsetA + i]! - buf[offsetB + i]!);
  }
  return total / THUMB_BYTES;
}

export function deduplicateAndCapCandidates(
  candidates: readonly CandidateTimestamp[],
  thumbs: Uint8Array,
  maxFinalFrames: number,
  threshold = DEDUP_PIXEL_DIFF_THRESHOLD
): CandidateTimestamp[] {
  if (candidates.length <= 1) {
    return [...candidates];
  }
  if (thumbs.byteLength < candidates.length * THUMB_BYTES) {
    return capCandidates(candidates, maxFinalFrames, true);
  }

  const kept: CandidateTimestamp[] = [candidates[0]!];
  let lastKeptIdx = 0;
  for (let i = 1; i < candidates.length; i++) {
    if (meanGrayPixelDiff(thumbs, lastKeptIdx, i) >= threshold) {
      kept.push(candidates[i]!);
      lastKeptIdx = i;
    }
  }

  if (kept.length === 1 && candidates.length >= 2) {
    kept.push(candidates[candidates.length - 1]!);
  }

  return capCandidates(kept, maxFinalFrames, true);
}

export function buildVideoSegmentsFromTimestamps(
  timestamps: readonly number[],
  durationSec: number,
  width: number,
  height: number
): VideoStoryboardSegment[] {
  if (timestamps.length === 0 || width <= 0 || height <= 0) {
    return [];
  }

  const ratio = width / height;
  const maxPerSheet = ratio < 0.8 || ratio > 1.25 ? 8 : 9;
  const sheetCount = Math.max(1, Math.min(3, Math.ceil(timestamps.length / maxPerSheet)));

  const chunks: number[][] = [];
  const baseSize = Math.floor(timestamps.length / sheetCount);
  let remainder = timestamps.length % sheetCount;
  let cursor = 0;
  for (let i = 0; i < sheetCount; i++) {
    const size = baseSize + (remainder > 0 ? 1 : 0);
    if (remainder > 0) remainder--;
    chunks.push(timestamps.slice(cursor, cursor + size));
    cursor += size;
  }

  const segments: VideoStoryboardSegment[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    let cols = 1;
    let rows = 1;
    let tileWidth: number;
    let tileHeight: number;

    if (chunk.length >= 2) {
      const layout = planStoryboardLayout(chunk.length, width, height);
      if (layout) {
        cols = layout.cols;
        rows = layout.rows;
        tileWidth = layout.tileWidth;
        tileHeight = layout.tileHeight;
      } else {
        const scale = Math.min(1, STORYBOARD_MAX_COMPOSITE_SIDE / width, STORYBOARD_MAX_COMPOSITE_SIDE / height);
        tileWidth = Math.max(1, Math.floor(width * scale));
        tileHeight = Math.max(1, Math.floor(height * scale));
      }
    } else {
      const scale = Math.min(1, STORYBOARD_MAX_COMPOSITE_SIDE / width, STORYBOARD_MAX_COMPOSITE_SIDE / height);
      tileWidth = Math.max(1, Math.floor(width * scale));
      tileHeight = Math.max(1, Math.floor(height * scale));
    }

    const startSec = i === 0 ? 0 : chunk[0]!;
    const endSec =
      i < chunks.length - 1
        ? chunks[i + 1]![0]!
        : Math.max(durationSec, chunk[chunk.length - 1]!);

    segments.push({
      startSec,
      endSec,
      timestamps: chunk,
      cols,
      rows,
      tileWidth,
      tileHeight,
    });
  }

  return segments;
}

function readRotationDegrees(stream: {
  tags?: { rotate?: unknown };
  side_data_list?: Array<{ rotation?: unknown }>;
}): number {
  const tagRotate = Number(stream.tags?.rotate);
  if (Number.isFinite(tagRotate) && tagRotate !== 0) {
    return tagRotate;
  }
  if (Array.isArray(stream.side_data_list)) {
    for (const item of stream.side_data_list) {
      const rot = Number(item?.rotation);
      if (Number.isFinite(rot) && rot !== 0) {
        return rot;
      }
    }
  }
  return 0;
}

async function probeVideoMetadata(
  ffprobeBin: string,
  filePath: string
): Promise<ProbedVideoMetadata> {
  const proc = Bun.spawn(
    [ffprobeBin, "-v", "error", "-show_streams", "-show_format", "-of", "json", filePath],
    { stdout: "pipe", stderr: "pipe" }
  );

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // ignore kill errors
    }
  }, VIDEO_PROCESS_TIMEOUT_MS);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      throw new Error("ffprobe timed out probing video metadata");
    }
    if (exitCode !== 0) {
      throw new Error(`ffprobe failed (${exitCode}): ${stderr.trim() || "unknown error"}`);
    }
    const parsed = JSON.parse(stdout) as {
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        width?: unknown;
        height?: unknown;
        duration?: unknown;
        tags?: { rotate?: unknown };
        side_data_list?: Array<{ rotation?: unknown }>;
      }>;
      format?: { duration?: unknown };
    };
    const streams = parsed.streams ?? [];
    const videoStream = streams.find((s) => s.codec_type === "video");
    if (!videoStream) {
      return {
        durationSec: 0,
        width: 0,
        height: 0,
        hasVideo: false,
        hasTextSubtitle: false,
      };
    }
    let width = Number(videoStream.width) || 0;
    let height = Number(videoStream.height) || 0;
    const rotation = readRotationDegrees(videoStream);
    if (Math.abs(Math.round(rotation)) % 180 === 90) {
      [width, height] = [height, width];
    }
    const durationSec = Number(parsed.format?.duration) || Number(videoStream.duration) || 0;
    const hasTextSubtitle = streams.some(
      (s) =>
        s.codec_type === "subtitle" &&
        TEXT_SUBTITLE_CODECS.has((s.codec_name ?? "").toLowerCase())
    );
    return {
      durationSec: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0,
      width,
      height,
      hasVideo: width > 0 && height > 0,
      hasTextSubtitle,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function detectSceneChanges(
  ffmpegBin: string,
  filePath: string
): Promise<number[]> {
  const { stderr, exitCode, timedOut } = await runProcess(
    [
      ffmpegBin,
      "-nostdin",
      "-hide_banner",
      "-nostats",
      "-i",
      filePath,
      "-an",
      "-sn",
      "-vf",
      `fps=${SCENE_DETECT_FPS},scale=320:-2,select='gt(scene,${SCENE_THRESHOLD})',showinfo`,
      "-f",
      "null",
      "-",
    ],
    VIDEO_PROCESS_TIMEOUT_MS,
    { captureStderr: true }
  );
  if (timedOut) {
    throw new Error("ffmpeg timed out detecting video scene changes");
  }
  if (exitCode !== 0) {
    throw new Error(`ffmpeg scene detection failed (${exitCode}): ${stderr.trim() || "unknown error"}`);
  }
  const scenes: number[] = [];
  for (const match of stderr.matchAll(/pts_time:([\d.]+)/g)) {
    const t = Number(match[1]);
    if (Number.isFinite(t) && t > 0) {
      scenes.push(t);
    }
  }
  scenes.sort((a, b) => a - b);
  return scenes;
}

async function extractGrayThumbnails(
  ffmpegBin: string,
  filePath: string,
  timestamps: readonly number[]
): Promise<Uint8Array> {
  const args = [ffmpegBin, "-nostdin", "-hide_banner", "-v", "error"];
  for (const t of timestamps) {
    args.push("-ss", t.toFixed(3), "-i", filePath);
  }
  const chains = timestamps.map(
    (_, i) => `[${i}:v]trim=end_frame=1,setpts=PTS-STARTPTS,scale=${THUMB_SIZE}:${THUMB_SIZE},format=gray[g${i}]`
  );
  const concatIn = timestamps.map((_, i) => `[g${i}]`).join("");
  const fc = `${chains.join(";")};${concatIn}concat=n=${timestamps.length}:v=1:a=0[out]`;
  args.push("-filter_complex", fc, "-map", "[out]", "-fps_mode", "passthrough", "-f", "rawvideo", "-");

  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // ignore kill errors
    }
  }, VIDEO_PROCESS_TIMEOUT_MS);

  try {
    const [stdoutBuf, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).arrayBuffer(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      throw new Error("ffmpeg timed out extracting video thumbnails");
    }
    if (exitCode !== 0) {
      throw new Error(`ffmpeg thumbnail extraction failed (${exitCode}): ${stderr.trim() || "unknown error"}`);
    }
    return new Uint8Array(stdoutBuf);
  } finally {
    clearTimeout(timer);
  }
}

async function runProcess(
  args: string[],
  timeoutMs: number,
  options?: { captureStdout?: boolean; captureStderr?: boolean }
): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut: boolean }> {
  const proc = Bun.spawn(args, {
    stdout: options?.captureStdout ? "pipe" : "ignore",
    stderr: "pipe",
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // ignore kill errors
    }
  }, timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      options?.captureStdout ? new Response(proc.stdout).text() : Promise.resolve(""),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

async function extractEmbeddedSubtitle(
  ffmpegBin: string,
  filePath: string
): Promise<string | undefined> {
  try {
    const { stdout, exitCode, timedOut } = await runProcess(
      [ffmpegBin, "-v", "error", "-i", filePath, "-map", "0:s:0", "-f", "srt", "-"],
      VIDEO_PROCESS_TIMEOUT_MS,
      { captureStdout: true }
    );
    if (timedOut || exitCode !== 0 || !stdout.trim()) {
      return undefined;
    }
    return parseSrtToCompactText(stdout);
  } catch {
    return undefined;
  }
}

export async function saveNormalizedVideo(
  bytes: Uint8Array,
  options: SaveNormalizedVideoOptions = {}
): Promise<NormalizedVideoResult> {
  const label = options.sourceLabel?.trim() || "Video";
  const maxBytes = options.maxBytes ?? MAX_VIDEO_BYTES;
  const maxDurationSec = options.maxDurationSec ?? MAX_VIDEO_DURATION_SEC;

  if (bytes.byteLength === 0) {
    throw new Error(`${label} video payload is empty`);
  }
  if (bytes.byteLength > maxBytes) {
    const mb = (bytes.byteLength / (1024 * 1024)).toFixed(1);
    const limitMb = Math.round(maxBytes / (1024 * 1024));
    throw new VideoLimitError(
      "size",
      `视频体积过大（${mb}MB），当前仅支持 ${limitMb}MB 以内的短视频。`
    );
  }

  const format = detectVideoFormat(bytes);
  const ct = (options.contentType ?? "").toLowerCase();
  if (format === "unknown" && (ct.startsWith("text/") || ct.startsWith("application/json"))) {
    throw new Error(`${label} video response is not a video (${options.contentType ?? "unknown"})`);
  }

  const ffmpegBin = options.ffmpegBin !== undefined ? options.ffmpegBin : Bun.which("ffmpeg");
  if (!ffmpegBin) {
    throw new Error(`${label} video storyboard requires ffmpeg, which is not available`);
  }
  const ffprobeBin = resolveFfprobeBin(ffmpegBin, options.ffprobeBin);
  if (!ffprobeBin) {
    throw new Error(`${label} video storyboard requires ffprobe, which is not available`);
  }

  const dir = options.dir ?? MEDIA_DIR;
  mkdirSync(dir, { recursive: true });
  const id = randomUUID();
  const rawExt = extForVideoFormat(format, options.contentType, options.filename, options.url);
  const rawPath = join(dir, `${id}-raw${rawExt}`);
  const imagePaths: string[] = [];

  await Bun.write(rawPath, bytes);
  try {
    const metadata = await probeVideoMetadata(ffprobeBin, rawPath);
    if (!metadata.hasVideo) {
      throw new Error(`${label} file does not contain a readable video stream`);
    }
    if (metadata.durationSec > maxDurationSec) {
      throw new VideoLimitError(
        "duration",
        `视频时长过长（${formatClockTime(metadata.durationSec)}），当前仅支持 ${formatClockTime(maxDurationSec)} 以内的短视频。`
      );
    }

    let segments: VideoStoryboardSegment[];
    if (metadata.durationSec > SMART_DETECT_MIN_DURATION_SEC) {
      const ratio = metadata.width / metadata.height;
      const maxPerSheet = ratio < 0.8 || ratio > 1.25 ? 8 : 9;
      const maxSheets = metadata.durationSec <= 30 ? 1 : metadata.durationSec <= 90 ? 2 : 3;
      const maxFinalFrames = maxSheets * maxPerSheet;
      const scenes = await detectSceneChanges(ffmpegBin, rawPath);
      const candidates = selectCandidateTimestamps(metadata.durationSec, scenes, maxFinalFrames);
      const thumbs = await extractGrayThumbnails(
        ffmpegBin,
        rawPath,
        candidates.map((c) => c.time)
      );
      const finalCandidates = deduplicateAndCapCandidates(candidates, thumbs, maxFinalFrames);
      segments = buildVideoSegmentsFromTimestamps(
        finalCandidates.map((c) => c.time),
        metadata.durationSec,
        metadata.width,
        metadata.height
      );
    } else {
      segments = planVideoStoryboards(metadata.durationSec, metadata.width, metadata.height);
    }
    if (segments.length === 0) {
      throw new Error(`${label} video dimensions are invalid`);
    }

    for (let idx = 0; idx < segments.length; idx++) {
      const seg = segments[idx]!;
      const tag = formatStoryboardTag({
        kind: "video",
        cols: seg.cols,
        rows: seg.rows,
        frames: seg.timestamps.length,
        startSec: seg.startSec,
        endSec: seg.endSec,
      });
      const prefix = segments.length > 1 ? `${id}-p${idx + 1}` : id;
      const outPath = join(dir, `${prefix}${tag}.png`);

      let args: string[];
      if (seg.timestamps.length === 1) {
        args = [
          ffmpegBin,
          "-y",
          "-v",
          "error",
          "-ss",
          seg.timestamps[0]!.toFixed(3),
          "-i",
          rawPath,
          "-frames:v",
          "1",
          "-vf",
          `scale=w=${seg.tileWidth}:h=${seg.tileHeight}:force_original_aspect_ratio=decrease:flags=lanczos,setsar=1,format=rgb24`,
          outPath,
        ];
      } else {
        args = [ffmpegBin, "-y", "-v", "error"];
        for (const t of seg.timestamps) {
          args.push("-ss", t.toFixed(3), "-i", rawPath);
        }
        const chains = seg.timestamps.map(
          (_, i) =>
            `[${i}:v]trim=end_frame=1,setpts=PTS-STARTPTS,scale=w=${seg.tileWidth}:h=${seg.tileHeight}:force_original_aspect_ratio=decrease:flags=lanczos,setsar=1[v${i}]`
        );
        const concatIn = seg.timestamps.map((_, i) => `[v${i}]`).join("");
        const fc = `${chains.join(";")};${concatIn}concat=n=${seg.timestamps.length}:v=1:a=0,format=rgb24,tile=${seg.cols}x${seg.rows}:nb_frames=${seg.timestamps.length}:padding=${STORYBOARD_PADDING}:margin=${STORYBOARD_MARGIN}:color=${STORYBOARD_BORDER_COLOR}[out]`;
        args.push("-filter_complex", fc, "-map", "[out]", "-frames:v", "1", outPath);
      }

      const { stderr, exitCode, timedOut } = await runProcess(args, VIDEO_PROCESS_TIMEOUT_MS);
      if (timedOut) {
        rmSync(outPath, { force: true });
        throw new Error(`ffmpeg timed out rendering ${label} video storyboard`);
      }
      if (exitCode !== 0) {
        rmSync(outPath, { force: true });
        throw new Error(
          `ffmpeg failed rendering ${label} video storyboard: ${stderr.trim() || `exit code ${exitCode}`}`
        );
      }
      if (statSync(outPath).size === 0) {
        rmSync(outPath, { force: true });
        throw new Error(`ffmpeg produced empty PNG for ${label} video storyboard`);
      }
      imagePaths.push(outPath);
    }

    const subtitleText = metadata.hasTextSubtitle
      ? await extractEmbeddedSubtitle(ffmpegBin, rawPath)
      : undefined;

    let videoId: string | undefined;
    if (options.videoCache && options.sessionId) {
      const cached = options.videoCache.put({
        bytes,
        ext: rawExt,
        durationSec: metadata.durationSec,
        width: metadata.width,
        height: metadata.height,
        sessionId: options.sessionId,
      });
      videoId = cached.videoId;
    }

    return {
      imagePaths,
      durationSec: metadata.durationSec,
      ...(subtitleText ? { subtitleText } : {}),
      ...(videoId ? { videoId } : {}),
    };
  } catch (err) {
    for (const p of imagePaths) {
      rmSync(p, { force: true });
    }
    throw err;
  } finally {
    rmSync(rawPath, { force: true });
  }
}

export async function extractVideoZoomFrames(
  videoPath: string,
  options: ExtractZoomFramesOptions
): Promise<ExtractedVideoFrame[]> {
  if (!existsSync(videoPath)) {
    throw new Error(`Video file not found: ${videoPath}`);
  }
  if (
    !Number.isFinite(options.startSec) ||
    !Number.isFinite(options.endSec) ||
    options.startSec < 0 ||
    options.endSec < options.startSec
  ) {
    throw new Error("Invalid zoom frame time range: require 0 <= startSec <= endSec");
  }

  const ffmpegBin = options.ffmpegBin !== undefined ? options.ffmpegBin : Bun.which("ffmpeg");
  if (!ffmpegBin) {
    throw new Error("Zoom frame extraction requires ffmpeg, which is not available");
  }

  let clampedStart = options.startSec;
  let clampedEnd = options.endSec;
  if (options.durationSec !== undefined && options.durationSec > 0) {
    const safeEnd = Math.max(0, options.durationSec - Math.min(0.25, options.durationSec * 0.05));
    clampedStart = Math.min(clampedStart, safeEnd);
    clampedEnd = Math.max(clampedStart, Math.min(clampedEnd, safeEnd));
  }

  let count = Math.min(
    ZOOM_FRAME_MAX_COUNT,
    Math.max(ZOOM_FRAME_MIN_COUNT, Math.round(options.count ?? ZOOM_FRAME_DEFAULT_COUNT))
  );
  if (clampedEnd - clampedStart < 0.05) {
    count = 1;
  }

  const timestamps: number[] = [];
  if (count === 1) {
    timestamps.push(Number(clampedStart.toFixed(3)));
  } else {
    for (let i = 0; i < count; i++) {
      const t = clampedStart + (i * (clampedEnd - clampedStart)) / (count - 1);
      timestamps.push(Number(t.toFixed(3)));
    }
  }

  const dir = options.dir ?? MEDIA_DIR;
  mkdirSync(dir, { recursive: true });
  const runId = randomUUID().slice(0, 8);
  const frames: ExtractedVideoFrame[] = [];

  try {
    for (let i = 0; i < timestamps.length; i++) {
      const ts = timestamps[i]!;
      const outPath = join(dir, `zoom-${runId}-${i}.png`);
      const { stderr, exitCode, timedOut } = await runProcess(
        [
          ffmpegBin,
          "-y",
          "-v",
          "error",
          "-ss",
          ts.toFixed(3),
          "-i",
          videoPath,
          "-frames:v",
          "1",
          "-vf",
          `scale=w='min(${ZOOM_FRAME_MAX_SIDE},iw)':h='min(${ZOOM_FRAME_MAX_SIDE},ih)':force_original_aspect_ratio=decrease:flags=lanczos,setsar=1,format=rgb24`,
          outPath,
        ],
        VIDEO_PROCESS_TIMEOUT_MS
      );
      if (timedOut) {
        rmSync(outPath, { force: true });
        throw new Error(`ffmpeg timed out extracting zoom frame at ${ts.toFixed(2)}s`);
      }
      if (exitCode !== 0) {
        rmSync(outPath, { force: true });
        throw new Error(
          `ffmpeg failed extracting zoom frame at ${ts.toFixed(2)}s: ${stderr.trim() || `exit code ${exitCode}`}`
        );
      }
      if (statSync(outPath).size === 0) {
        rmSync(outPath, { force: true });
        throw new Error(`ffmpeg produced empty zoom frame PNG at ${ts.toFixed(2)}s`);
      }
      frames.push({ path: outPath, timestampSec: ts });
    }
    return frames;
  } catch (err) {
    for (const frame of frames) {
      rmSync(frame.path, { force: true });
    }
    throw err;
  }
}
