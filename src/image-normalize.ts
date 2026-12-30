import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";

export const MEDIA_DIR = join(tmpdir(), "nota-bot-media");

const IMAGE_CONVERT_TIMEOUT_MS = 15_000;
export const STORYBOARD_MAX_COMPOSITE_SIDE = 1920;
export const STORYBOARD_PADDING = 6;
export const STORYBOARD_MARGIN = 6;
export const STORYBOARD_BORDER_COLOR = "0xD1D5DB";
const STORYBOARD_SUFFIX_RE = /-storyboard-(\d+)x(\d+)-(\d+)f(?=\.[^.]+$)/;
const VIDEO_STORYBOARD_SUFFIX_RE = /-vstoryboard-(\d+)x(\d+)-(\d+)f-(\d+)s-(\d+)s(?=\.[^.]+$)/;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".apng", ".jfif"]);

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

export interface SaveNormalizedImageOptions {
  contentType?: string | null;
  url?: string;
  dir?: string;
  ffmpegBin?: string | null;
  ffprobeBin?: string | null;
  sourceLabel?: string;
}

interface ProbedVideoInfo {
  width: number;
  height: number;
  frameCount: number;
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

function extFromContentTypeOrUrl(contentType: string | null, url: string): string {
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("jpeg") || ct.includes("jpg")) return ".jpg";
  if (ct.includes("webp")) return ".webp";
  if (ct.includes("gif")) return ".gif";
  if (ct.includes("bmp")) return ".bmp";
  if (ct.includes("apng")) return ".apng";
  if (ct.includes("png")) return ".png";
  const urlExt = getFileExtension(url);
  if (IMAGE_EXTS.has(urlExt)) return urlExt;
  return ".png";
}

function startsWithAscii(bytes: Uint8Array, offset: number, ascii: string): boolean {
  if (offset + ascii.length > bytes.length) return false;
  for (let i = 0; i < ascii.length; i++) {
    if (bytes[offset + i] !== ascii.charCodeAt(i)) return false;
  }
  return true;
}

function isAnimatedPngBytes(bytes: Uint8Array): boolean {
  let offset = PNG_SIGNATURE.length;
  while (offset + 8 <= bytes.length) {
    const chunkLength =
      bytes[offset]! * 0x1000000 +
      ((bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!);
    const typeOffset = offset + 4;
    if (startsWithAscii(bytes, typeOffset, "acTL")) return true;
    if (startsWithAscii(bytes, typeOffset, "IDAT")) return false;
    const nextOffset = offset + 8 + chunkLength + 4;
    if (nextOffset <= offset || nextOffset > bytes.length) return false;
    offset = nextOffset;
  }
  return false;
}

export function detectImageFormat(bytes: Uint8Array): ImageFormat {
  if (
    bytes.length >= 4 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff &&
    bytes[3] !== 0xf7
  ) {
    return "jpeg";
  }
  if (bytes.length >= PNG_SIGNATURE.length && PNG_SIGNATURE.every((b, i) => bytes[i] === b)) {
    return isAnimatedPngBytes(bytes) ? "apng" : "png";
  }
  if (startsWithAscii(bytes, 0, "GIF87a") || startsWithAscii(bytes, 0, "GIF89a")) {
    return "gif";
  }
  if (startsWithAscii(bytes, 0, "RIFF") && startsWithAscii(bytes, 8, "WEBP")) {
    return "webp";
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "bmp";
  }
  return "unknown";
}

function extForImageFormat(format: ImageFormat, contentType?: string | null, url?: string): string {
  switch (format) {
    case "jpeg":
      return ".jpg";
    case "png":
      return ".png";
    case "apng":
      return ".apng";
    case "gif":
      return ".gif";
    case "webp":
      return ".webp";
    case "bmp":
      return ".bmp";
    default:
      return extFromContentTypeOrUrl(contentType ?? null, url ?? "");
  }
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

export function resolveFfprobeBin(
  ffmpegBin: string,
  override?: string | null
): string | null {
  if (override !== undefined) {
    return override;
  }
  if (ffmpegBin.includes("/") || ffmpegBin.includes("\\")) {
    const exeName = process.platform === "win32" ? "ffprobe.exe" : "ffprobe";
    const sibling = join(dirname(ffmpegBin), exeName);
    if (existsSync(sibling)) {
      return sibling;
    }
  }
  return Bun.which("ffprobe");
}

async function probeVideoInfo(
  ffprobeBin: string,
  filePath: string
): Promise<ProbedVideoInfo | undefined> {
  const proc = Bun.spawn(
    [
      ffprobeBin,
      "-v",
      "error",
      "-count_frames",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height,nb_read_frames",
      "-of",
      "json",
      filePath,
    ],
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
  }, IMAGE_CONVERT_TIMEOUT_MS);

  try {
    const [stdout, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    if (timedOut || exitCode !== 0) {
      return undefined;
    }
    const parsed = JSON.parse(stdout) as {
      streams?: Array<{ width?: unknown; height?: unknown; nb_read_frames?: unknown }>;
    };
    const stream = parsed.streams?.[0];
    if (!stream) return undefined;
    const width = Number(stream.width);
    const height = Number(stream.height);
    const frameCount = Number(stream.nb_read_frames);
    if (!Number.isFinite(width) || !Number.isFinite(height) || !Number.isFinite(frameCount)) {
      return undefined;
    }
    if (width <= 0 || height <= 0 || frameCount <= 0) {
      return undefined;
    }
    return { width, height, frameCount };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function saveNormalizedImage(
  bytes: Uint8Array,
  options: SaveNormalizedImageOptions = {}
): Promise<string> {
  const label = options.sourceLabel?.trim() || "Image";
  if (bytes.byteLength === 0) {
    throw new Error(`${label} image payload is empty`);
  }

  const format = detectImageFormat(bytes);
  const dir = options.dir ?? MEDIA_DIR;
  mkdirSync(dir, { recursive: true });

  if (format === "jpeg") {
    const filePath = join(dir, `${randomUUID()}.jpg`);
    await Bun.write(filePath, bytes);
    return filePath;
  }

  if (format === "png") {
    const filePath = join(dir, `${randomUUID()}.png`);
    await Bun.write(filePath, bytes);
    return filePath;
  }

  const ct = (options.contentType ?? "").toLowerCase();
  if (format === "unknown" && (ct.startsWith("text/") || ct.startsWith("application/json"))) {
    throw new Error(`${label} image response is not an image (${options.contentType ?? "unknown"})`);
  }

  const rawExt = extForImageFormat(format, options.contentType, options.url);
  const ffmpegBin = options.ffmpegBin !== undefined ? options.ffmpegBin : Bun.which("ffmpeg");
  if (!ffmpegBin) {
    if (format === "apng" || format === "unknown") {
      throw new Error(`Unsupported ${label} image format (${format}) and ffmpeg is not available`);
    }
    const filePath = join(dir, `${randomUUID()}${rawExt}`);
    await Bun.write(filePath, bytes);
    return filePath;
  }

  const id = randomUUID();
  const rawPath = join(dir, `${id}-raw${rawExt}`);
  let outPath = join(dir, `${id}.png`);
  await Bun.write(rawPath, bytes);

  let layout: StoryboardLayout | undefined;
  try {
    if (format === "gif" || format === "apng" || format === "webp") {
      const ffprobeBin = resolveFfprobeBin(ffmpegBin, options.ffprobeBin);
      if (ffprobeBin) {
        const info = await probeVideoInfo(ffprobeBin, rawPath);
        if (info) {
          layout = planStoryboardLayout(info.frameCount, info.width, info.height);
        }
      }
    }

    let ffmpegArgs: string[];
    if (layout) {
      const tag = formatStoryboardTag({
        cols: layout.cols,
        rows: layout.rows,
        frames: layout.frameIndices.length,
      });
      outPath = join(dir, `${id}${tag}.png`);
      const selectExpr = layout.frameIndices.map((idx) => `eq(n\\,${idx})`).join("+");
      const filterComplex = [
        `[0:v]select='${selectExpr}',setpts=N/TB,scale=${layout.tileWidth}:${layout.tileHeight}:flags=lanczos,setsar=1,format=rgba,split[fg][ref]`,
        `[ref]drawbox=x=0:y=0:w=iw:h=ih:color=white@1:t=fill,format=rgba[bg]`,
        `[bg][fg]overlay=shortest=1:format=auto,format=rgb24,tile=${layout.cols}x${layout.rows}:nb_frames=${layout.frameIndices.length}:padding=${STORYBOARD_PADDING}:margin=${STORYBOARD_MARGIN}:color=${STORYBOARD_BORDER_COLOR}[out]`,
      ].join(";");
      ffmpegArgs = [
        ffmpegBin,
        "-y",
        "-v",
        "error",
        "-i",
        rawPath,
        "-filter_complex",
        filterComplex,
        "-map",
        "[out]",
        "-frames:v",
        "1",
        outPath,
      ];
    } else {
      ffmpegArgs = [ffmpegBin, "-y", "-v", "error", "-i", rawPath, "-frames:v", "1", outPath];
    }

    const proc = Bun.spawn(ffmpegArgs, { stdout: "ignore", stderr: "pipe" });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill();
      } catch {
        // ignore kill errors
      }
    }, IMAGE_CONVERT_TIMEOUT_MS);

    try {
      const [stderr, exitCode] = await Promise.all([
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (timedOut) {
        rmSync(outPath, { force: true });
        throw new Error(`ffmpeg timed out converting ${label} ${format} image`);
      }
      if (exitCode !== 0) {
        rmSync(outPath, { force: true });
        const detail = stderr.trim() || `exit code ${exitCode}`;
        throw new Error(`ffmpeg failed converting ${label} ${format} image: ${detail}`);
      }
      if (statSync(outPath).size === 0) {
        rmSync(outPath, { force: true });
        throw new Error(`ffmpeg produced empty PNG for ${label} ${format} image`);
      }
      return outPath;
    } catch (err) {
      rmSync(outPath, { force: true });
      throw err;
    } finally {
      clearTimeout(timer);
    }
  } finally {
    rmSync(rawPath, { force: true });
  }
}
