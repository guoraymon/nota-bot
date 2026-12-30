import { rmSync } from "node:fs";
import { formatClockTime } from "./image-normalize";
import type { McpToolDefinition } from "./mcp/host-tool-server";
import type { VideoCache } from "./video-cache";
import { extractVideoZoomFrames } from "./video-normalize";

export type VideoVisionFn = (
  images: string[],
  options?: { prompt?: string }
) => Promise<string>;

export interface VideoToolsOptions {
  cache: VideoCache;
  vision?: VideoVisionFn;
  tempDir?: string;
  ffmpegBin?: string | null;
}

export interface VideoToolsController {
  tools: McpToolDefinition[];
  attachVision(fn: VideoVisionFn): void;
}

function buildZoomVisionPrompt(
  timestamps: readonly number[],
  focus?: string
): string {
  const frameList = timestamps
    .map((ts, idx) => `- 第 ${idx + 1} 张：${formatClockTime(ts)}（${ts.toFixed(1)}s）`)
    .join("\n");
  const lines = [
    "请仔细查看以下按时间顺序截取的视频独立高清单帧：",
    frameList,
    "请客观、准确地提取画面中可见的关键文字、报错信息、弹窗文案、数值、按钮或界面状态变化；只陈述直接可见的事实，看不清的地方如实说明，不要臆测，也不要寒暄。",
  ];
  if (focus) {
    lines.push(`本次重点关注：${focus}`);
  }
  return lines.join("\n");
}

export function createVideoTools(options: VideoToolsOptions): VideoToolsController {
  let visionFn = options.vision;

  const tools: McpToolDefinition[] = [
    {
      name: "view_video_frames",
      scopes: ["chat"],
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      description:
        "Extract 1–4 independent high-resolution frames from a cached video for a specific time range and return a focused visual description of fine details (such as small error text, dialogs, or numbers).",
      inputSchema: {
        type: "object",
        properties: {
          videoId: {
            type: "string",
            description:
              "视频 ID（来自消息中的 [视频元信息]）；省略时默认查看当前会话最近一次缓存的视频。",
          },
          startSec: {
            type: "number",
            description: "要放大查看的起始时间（秒，>= 0）。",
          },
          endSec: {
            type: "number",
            description: "要放大查看的结束时间（秒，>= startSec）。",
          },
          count: {
            type: "integer",
            description: "截取的高清单帧数量（1–4，默认 2）。",
          },
          focus: {
            type: "string",
            description: "可选：本次重点想看清的画面细节（如弹窗报错文案、具体数值、按钮状态）。",
          },
        },
        required: ["startSec", "endSec"],
        additionalProperties: false,
      },
      handler: async (args, turnCtx) => {
        const sessionId = turnCtx?.sessionId?.trim();
        if (!sessionId) {
          throw new Error("Missing chat sessionId for view_video_frames");
        }
        if (!visionFn) {
          throw new Error("Video frame vision reader is not attached");
        }

        const startSec = Number(args.startSec);
        const endSec = Number(args.endSec);
        if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec < startSec) {
          throw new Error("startSec and endSec must be finite numbers with 0 <= startSec <= endSec");
        }
        const count =
          args.count !== undefined && Number.isFinite(Number(args.count))
            ? Number(args.count)
            : undefined;
        const videoId =
          typeof args.videoId === "string" && args.videoId.trim()
            ? args.videoId.trim()
            : undefined;
        const focus =
          typeof args.focus === "string" && args.focus.trim()
            ? args.focus.trim()
            : undefined;

        const entry = options.cache.getForSession(sessionId, videoId);
        if (!entry) {
          return "未找到可查阅的视频缓存（可能已超过保留期或不属于当前会话）。";
        }

        const frames = await extractVideoZoomFrames(entry.filePath, {
          startSec,
          endSec,
          count,
          durationSec: entry.durationSec,
          dir: options.tempDir,
          ffmpegBin: options.ffmpegBin,
        });

        try {
          const prompt = buildZoomVisionPrompt(
            frames.map((f) => f.timestampSec),
            focus
          );
          const summary = await visionFn(
            frames.map((f) => f.path),
            { prompt }
          );
          const firstTs = frames[0]!.timestampSec;
          const lastTs = frames[frames.length - 1]!.timestampSec;
          const tsList = frames
            .map((f) => `${formatClockTime(f.timestampSec)}(${f.timestampSec.toFixed(1)}s)`)
            .join(", ");
          return [
            `[视频高清查帧 videoId=${entry.videoId} | 区间 ${formatClockTime(firstTs)}–${formatClockTime(lastTs)} | 采样时刻: ${tsList}]`,
            summary,
          ].join("\n");
        } finally {
          for (const frame of frames) {
            try {
              rmSync(frame.path, { force: true });
            } catch {
              // ignore cleanup errors
            }
          }
        }
      },
    },
  ];

  return {
    tools,
    attachVision(fn) {
      visionFn = fn;
    },
  };
}
