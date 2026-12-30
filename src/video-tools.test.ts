import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VideoCache } from "./video-cache";
import { createVideoTools } from "./video-tools";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nota-vid-tools-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("view_video_frames MCP tool", () => {
  test("extracts high-res frames, enforces session isolation, forwards focus, and cleans up temp PNGs", async () => {
    if (!Bun.which("ffmpeg")) return;
    const dir = makeTempDir();
    const cacheDir = makeTempDir();
    const tempDir = makeTempDir();

    const mp4 = join(dir, "sample.mp4");
    Bun.spawnSync([
      "ffmpeg", "-y", "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=duration=8:size=640x360:rate=10",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      mp4,
    ]);
    const cache = new VideoCache({ dir: cacheDir });
    const entry = cache.put({
      bytes: new Uint8Array(readFileSync(mp4)),
      ext: ".mp4",
      durationSec: 8,
      width: 640,
      height: 360,
      sessionId: "qq-group-1",
    });

    const seen: Array<{ images: string[]; prompt?: string; existed: boolean[] }> = [];
    const controller = createVideoTools({
      cache,
      tempDir,
      vision: async (images, opts) => {
        seen.push({
          images: [...images],
          prompt: opts?.prompt,
          existed: images.map((p) => existsSync(p)),
        });
        return "可见红色测试数字 42";
      },
    });
    const tool = controller.tools.find((t) => t.name === "view_video_frames")!;

    // Session isolation check
    const denied = await tool.handler(
      { videoId: entry.videoId, startSec: 1, endSec: 3 },
      { turnId: "t1", scope: "chat", sessionId: "other-session" }
    );
    expect(denied).toContain("未找到可查阅的视频缓存");
    expect(seen).toHaveLength(0);

    // Invalid range check
    await expect(
      tool.handler(
        { startSec: 5, endSec: 2 },
        { turnId: "t2", scope: "chat", sessionId: "qq-group-1" }
      )
    ).rejects.toThrow("startSec");

    // Default latest video lookup with focus
    const result = await tool.handler(
      { startSec: 1, endSec: 5, count: 3, focus: "确认弹窗报错码" },
      { turnId: "t3", scope: "chat", sessionId: "qq-group-1" }
    );
    expect(result).toContain(`videoId=${entry.videoId}`);
    expect(result).toContain("00:01–00:05");
    expect(result).toContain("可见红色测试数字 42");
    expect(result).not.toContain(cacheDir);

    expect(seen).toHaveLength(1);
    expect(seen[0]!.images).toHaveLength(3);
    expect(seen[0]!.existed).toEqual([true, true, true]);
    expect(seen[0]!.prompt).toContain("确认弹窗报错码");
    expect(seen[0]!.prompt).toContain("第 1 张：00:01");
    expect(seen[0]!.prompt).toContain("第 3 张：00:05");

    // Extracted temp frames must be cleaned up after vision call
    for (const imgPath of seen[0]!.images) {
      expect(existsSync(imgPath)).toBe(false);
    }
  });
});
