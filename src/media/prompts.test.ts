import { describe, expect, test } from "bun:test";
import {
  buildVisionPrompt,
  buildZoomVisionPrompt,
  DEFAULT_VISION_PROMPT,
  formatStoryboardImageItem,
} from "./prompts";

describe("media prompts", () => {
  test("buildVisionPrompt returns default prompt and stable hash for static images", () => {
    const first = buildVisionPrompt(["/tmp/a.png", "/tmp/b.jpg"]);
    const second = buildVisionPrompt(["/tmp/c.png"]);
    expect(first.prompt).toBe(DEFAULT_VISION_PROMPT);
    expect(first.promptHash).toBe(second.promptHash);
    expect(first.promptHash).toHaveLength(12);
  });

  test("buildVisionPrompt annotates single animated and video storyboards with distinct hashes", () => {
    const staticRes = buildVisionPrompt(["/tmp/a.png"]);
    const animRes = buildVisionPrompt(["/tmp/a-storyboard-3x2-6f.png"]);
    const videoRes = buildVisionPrompt(["/tmp/v-vstoryboard-2x4-8f-10s-35s.png"]);

    expect(animRes.prompt).toContain("动图按时间均匀抽帧拼成的分镜图（3列×2行，共 6 帧");
    expect(videoRes.prompt).toContain("短视频按时间均匀抽帧拼成的分镜图（时间段 00:10–00:35，2列×4行，共 8 帧");
    expect(animRes.promptHash).not.toBe(staticRes.promptHash);
    expect(videoRes.promptHash).not.toBe(animRes.promptHash);
  });

  test("buildVisionPrompt annotates mixed static and storyboard images", () => {
    const animMixed = buildVisionPrompt(["/tmp/static.png", "/tmp/a-storyboard-2x2-4f.png"]);
    expect(animMixed.prompt).toContain("第 2 张：2列×2行，共 4 帧");

    const videoMixed = buildVisionPrompt([
      "/tmp/v-vstoryboard-2x2-4f-0s-15s.png",
      "/tmp/static.png",
    ]);
    expect(videoMixed.prompt).toContain("第 1 张：视频分镜图（时间段 00:00–00:15，2列×2行，共 4 帧）");
    expect(videoMixed.prompt).toContain("其余为静态图片");
  });

  test("formatStoryboardImageItem leaves static paths plain and annotates storyboards", () => {
    expect(formatStoryboardImageItem("/tmp/static.png")).toBe("- /tmp/static.png");
    expect(formatStoryboardImageItem("/tmp/a-storyboard-3x2-6f.png")).toBe(
      "- /tmp/a-storyboard-3x2-6f.png（动图分镜图：3列×2行共 6 帧，按从左到右、从上到下为时间顺序）"
    );
    expect(formatStoryboardImageItem("/tmp/v-vstoryboard-2x3-6f-5s-20s.png")).toBe(
      "- /tmp/v-vstoryboard-2x3-6f-5s-20s.png（视频分镜图 00:05–00:20：2列×3行共 6 帧，按从左到右、从上到下为时间顺序）"
    );
  });

  test("buildZoomVisionPrompt formats timestamps and appends focus only when provided", () => {
    const withoutFocus = buildZoomVisionPrompt([12.5, 18]);
    expect(withoutFocus).toContain("- 第 1 张：00:12（12.5s）");
    expect(withoutFocus).toContain("- 第 2 张：00:18（18.0s）");
    expect(withoutFocus).not.toContain("本次重点关注：");

    const withFocus = buildZoomVisionPrompt([12.5], "弹窗报错文案");
    expect(withFocus).toContain("本次重点关注：弹窗报错文案");
  });
});
