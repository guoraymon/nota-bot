import { rmSync } from "node:fs";
import {
  formatClockTime,
  MAX_VIDEO_BYTES,
  VIDEO_FETCH_TIMEOUT_MS,
  VideoLimitError,
  type NormalizedVideoResult,
} from "./types";
import { saveNormalizedVideo, type SaveNormalizedVideoOptions } from "./video";

export interface FetchAndNormalizeVideoOptions extends SaveNormalizedVideoOptions {
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}

export interface IngestInboundMediaOptions<TImage, TVideo> {
  images?: readonly TImage[];
  videos?: readonly TVideo[];
  downloadImage: (item: TImage) => Promise<string>;
  downloadVideo: (item: TVideo) => Promise<NormalizedVideoResult>;
}

export interface IngestedMediaBatch {
  readonly imagePaths: string[];
  readonly videoMetaContext?: string;
  readonly subtitleContext?: string;
  readonly contextBlocks: string[];
  cleanup(): void;
}

export function assertVideoSizeWithinLimit(
  byteLength: number,
  maxBytes = MAX_VIDEO_BYTES
): void {
  if (Number.isFinite(byteLength) && byteLength > maxBytes) {
    const mb = (byteLength / (1024 * 1024)).toFixed(1);
    const limitMb = Math.round(maxBytes / (1024 * 1024));
    throw new VideoLimitError(
      "size",
      `视频体积过大（${mb}MB），当前仅支持 ${limitMb}MB 以内的短视频。`
    );
  }
}

export async function fetchAndNormalizeVideo(
  url: string,
  options: FetchAndNormalizeVideoOptions = {}
): Promise<NormalizedVideoResult> {
  const fetchFn = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? VIDEO_FETCH_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_VIDEO_BYTES;
  const label = options.sourceLabel?.trim() || "Video";

  const res = await fetchFn(url, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`${label} video download failed (${res.status})`);
  }

  const contentLength = Number(res.headers.get("content-length") ?? "0");
  assertVideoSizeWithinLimit(contentLength, maxBytes);

  const bytes = new Uint8Array(await res.arrayBuffer());
  return saveNormalizedVideo(bytes, {
    ...options,
    contentType: options.contentType ?? res.headers.get("content-type"),
    url: options.url ?? url,
    maxBytes,
  });
}

export async function ingestInboundMedia<TImage, TVideo>(
  options: IngestInboundMediaOptions<TImage, TVideo>
): Promise<IngestedMediaBatch> {
  const imagePaths: string[] = [];
  const subtitleBlocks: string[] = [];
  const videoMetaLines: string[] = [];
  let cleaned = false;

  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    for (const imgPath of imagePaths) {
      try {
        rmSync(imgPath, { force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  };

  try {
    for (const item of options.images ?? []) {
      imagePaths.push(await options.downloadImage(item));
    }
    for (const item of options.videos ?? []) {
      const video = await options.downloadVideo(item);
      imagePaths.push(...video.imagePaths);
      if (video.subtitleText) {
        subtitleBlocks.push(video.subtitleText);
      }
      if (video.videoId) {
        videoMetaLines.push(
          `- videoId=${video.videoId}, 时长 ${formatClockTime(video.durationSec)}`
        );
      }
    }
  } catch (err) {
    cleanup();
    throw err;
  }

  const videoMetaContext =
    videoMetaLines.length > 0
      ? `[视频元信息（如需放大看某时间段细节，可调用 view_video_frames）]\n${videoMetaLines.join("\n")}`
      : undefined;
  const subtitleContext =
    subtitleBlocks.length > 0
      ? `[视频内嵌字幕]\n${subtitleBlocks.join("\n---\n")}`
      : undefined;
  const contextBlocks = [videoMetaContext, subtitleContext].filter(
    (block): block is string => Boolean(block)
  );

  return {
    imagePaths,
    ...(videoMetaContext ? { videoMetaContext } : {}),
    ...(subtitleContext ? { subtitleContext } : {}),
    contextBlocks,
    cleanup,
  };
}

export function getMediaUserErrorMessage(err: unknown): string | undefined {
  return err instanceof VideoLimitError ? err.message : undefined;
}
