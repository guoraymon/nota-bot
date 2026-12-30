import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, statSync } from "node:fs";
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

export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
export const MAX_VIDEO_DURATION_SEC = 180;
export const VIDEO_FETCH_TIMEOUT_MS = 30_000;
const VIDEO_PROCESS_TIMEOUT_MS = 30_000;
const VIDEO_SUBTITLE_MAX_CHARS = 4_000;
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
}

export interface ProbedVideoMetadata {
  readonly durationSec: number;
  readonly width: number;
  readonly height: number;
  readonly hasVideo: boolean;
  readonly hasTextSubtitle: boolean;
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

async function runProcess(
  args: string[],
  timeoutMs: number,
  options?: { captureStdout?: boolean }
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

    const segments = planVideoStoryboards(metadata.durationSec, metadata.width, metadata.height);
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

    return {
      imagePaths,
      durationSec: metadata.durationSec,
      ...(subtitleText ? { subtitleText } : {}),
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
