import { createHash } from "node:crypto";
import { formatClockTime, parseStoryboardInfo, type StoryboardInfo } from "./types";

export const VIDEO_TOOLS_PROMPT = [
  "## 视频高清放大查帧工具说明",
  "当消息中包含 `[视频元信息]` 且初看分镜图里某些秒数的文字、数值、报错弹窗不够清晰，或用户追问视频中某个具体时间点的细节时，可调用 `view_video_frames` 截取该时间段的 1–4 张独立高清单帧进行放大识图。",
  "调用时尽量缩小 `startSec`–`endSec` 时间区间，并在 `focus` 中写明想确认的重点细节；不要对已经看清楚的内容重复调用。",
].join("\n");

export const DEFAULT_VISION_PROMPT = [
  "请客观、简洁地描述图片中的关键内容。",
  "如果是截图、报错、聊天记录、表格或界面，请准确提取其中可见的关键文字、数字、按钮/选项名称、红圈/箭头等标注位置与异常信息。",
  "只陈述画面中直接可见的事实，不要臆测看不清的内容，不要替界面元素做主观业务定性或脑补因果结论，也不要寒暄。",
].join("\n");

const VISION_PROMPT_HASH = createHash("sha256")
  .update(DEFAULT_VISION_PROMPT)
  .digest("hex")
  .slice(0, 12);

function describeStoryboardLabel(info: StoryboardInfo): string {
  if (info.kind === "video") {
    const start = formatClockTime(info.startSec ?? 0);
    const end = formatClockTime(info.endSec ?? 0);
    return `视频分镜图（时间段 ${start}–${end}，${info.cols}列×${info.rows}行，共 ${info.frames} 帧）`;
  }
  return `${info.cols}列×${info.rows}行，共 ${info.frames} 帧`;
}

export function buildVisionPrompt(images: string[]): { prompt: string; promptHash: string } {
  const storyboards = images
    .map((imgPath, idx) => ({ idx, info: parseStoryboardInfo(imgPath) }))
    .filter(
      (entry): entry is { idx: number; info: NonNullable<typeof entry.info> } =>
        Boolean(entry.info)
    );

  if (storyboards.length === 0) {
    return { prompt: DEFAULT_VISION_PROMPT, promptHash: VISION_PROMPT_HASH };
  }

  let extra: string;
  if (images.length === 1) {
    const { info } = storyboards[0]!;
    if (info.kind === "video") {
      const start = formatClockTime(info.startSec ?? 0);
      const end = formatClockTime(info.endSec ?? 0);
      extra = `注意：这是一张由短视频按时间均匀抽帧拼成的分镜图（时间段 ${start}–${end}，${info.cols}列×${info.rows}行，共 ${info.frames} 帧，按从左到右、从上到下为时间顺序）。请按时间顺序概括画面中的操作步骤、场景变化、动作过程以及各阶段出现的文字、弹窗或界面状态变化。`;
    } else {
      extra = `注意：这是一张由动图按时间均匀抽帧拼成的分镜图（${info.cols}列×${info.rows}行，共 ${info.frames} 帧，按从左到右、从上到下为时间顺序）。请重点描述画面随时间的发展过程、动作/表情变化以及文字或界面的前后变化。`;
    }
  } else {
    const hasVideo = storyboards.some(({ info }) => info.kind === "video");
    const lines = storyboards.map(
      ({ idx, info }) => `- 第 ${idx + 1} 张：${describeStoryboardLabel(info)}`
    );
    if (hasVideo) {
      const hasStatic = storyboards.length < images.length;
      extra = [
        `注意：以下图片为按时间均匀抽帧拼成的分镜图（每张均按从左到右、从上到下为时间顺序）${hasStatic ? "，其余为静态图片" : ""}：`,
        ...lines,
        "描述分镜图时请按时间顺序概括操作步骤、场景/动作变化以及文字、弹窗或界面状态的前后变化。",
      ].join("\n");
    } else {
      extra = [
        "注意：以下图片为动图按时间均匀抽帧拼成的分镜图（每张均按从左到右、从上到下为时间顺序），其余为静态图片：",
        ...lines,
        "描述分镜图时请重点说明画面随时间的发展过程、动作/表情变化以及文字或界面的前后变化。",
      ].join("\n");
    }
  }

  const prompt = `${DEFAULT_VISION_PROMPT}\n${extra}`;
  const promptHash = createHash("sha256").update(prompt).digest("hex").slice(0, 12);
  return { prompt, promptHash };
}

export function formatStoryboardImageItem(imagePath: string): string {
  const sb = parseStoryboardInfo(imagePath);
  if (!sb) return `- ${imagePath}`;
  if (sb.kind === "video") {
    const start = formatClockTime(sb.startSec ?? 0);
    const end = formatClockTime(sb.endSec ?? 0);
    return `- ${imagePath}（视频分镜图 ${start}–${end}：${sb.cols}列×${sb.rows}行共 ${sb.frames} 帧，按从左到右、从上到下为时间顺序）`;
  }
  return `- ${imagePath}（动图分镜图：${sb.cols}列×${sb.rows}行共 ${sb.frames} 帧，按从左到右、从上到下为时间顺序）`;
}

export function buildZoomVisionPrompt(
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
