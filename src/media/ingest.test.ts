import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fetchAndNormalizeVideo,
  getMediaUserErrorMessage,
  ingestInboundMedia,
  MAX_VIDEO_BYTES,
  VideoLimitError,
} from "./index";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nota-media-ingest-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("media ingest helpers", () => {
  test("fetchAndNormalizeVideo rejects oversized Content-Length before reading body", async () => {
    let bodyRead = false;
    const response = {
      ok: true,
      status: 200,
      headers: new Headers({
        "content-type": "video/mp4",
        "content-length": String(MAX_VIDEO_BYTES + 1024),
      }),
      arrayBuffer: async () => {
        bodyRead = true;
        return new ArrayBuffer(0);
      },
    } as unknown as Response;

    await expect(
      fetchAndNormalizeVideo("https://cdn.example.com/big.mp4", {
        sourceLabel: "Test",
        fetch: async () => response,
      })
    ).rejects.toBeInstanceOf(VideoLimitError);
    expect(bodyRead).toBe(false);
  });

  test("fetchAndNormalizeVideo throws on non-2xx HTTP status", async () => {
    await expect(
      fetchAndNormalizeVideo("https://cdn.example.com/missing.mp4", {
        sourceLabel: "Test",
        fetch: async () => new Response("not found", { status: 404 }),
      })
    ).rejects.toThrow("Test video download failed (404)");
  });

  test("ingestInboundMedia collects images, formats video meta and subtitles, and cleans up idempotently", async () => {
    const dir = makeTempDir();
    const img1 = join(dir, "img1.png");
    const v1 = join(dir, "v1-storyboard.png");
    const v2 = join(dir, "v2-storyboard.png");
    writeFileSync(img1, "img1");
    writeFileSync(v1, "v1");
    writeFileSync(v2, "v2");

    const batch = await ingestInboundMedia({
      images: ["i1"],
      videos: ["vidA", "vidB"],
      downloadImage: async () => img1,
      downloadVideo: async (id) =>
        id === "vidA"
          ? {
              imagePaths: [v1],
              durationSec: 65,
              videoId: "abc123",
              subtitleText: "[00:01] hello",
            }
          : {
              imagePaths: [v2],
              durationSec: 12,
              videoId: "def456",
              subtitleText: "[00:02] world",
            },
    });

    expect(batch.imagePaths).toEqual([img1, v1, v2]);
    expect(batch.videoMetaContext).toBe(
      [
        "[视频元信息（如需放大看某时间段细节，可调用 view_video_frames）]",
        "- videoId=abc123, 时长 01:05",
        "- videoId=def456, 时长 00:12",
      ].join("\n")
    );
    expect(batch.subtitleContext).toBe("[视频内嵌字幕]\n[00:01] hello\n---\n[00:02] world");
    expect(batch.contextBlocks).toEqual([batch.videoMetaContext!, batch.subtitleContext!]);

    batch.cleanup();
    expect(existsSync(img1)).toBe(false);
    expect(existsSync(v1)).toBe(false);
    expect(existsSync(v2)).toBe(false);
    // idempotent second call
    expect(() => batch.cleanup()).not.toThrow();
  });

  test("ingestInboundMedia cleans up partial downloads when a later item fails", async () => {
    const dir = makeTempDir();
    const img1 = join(dir, "img1.png");
    writeFileSync(img1, "img1");

    await expect(
      ingestInboundMedia({
        images: ["i1"],
        videos: ["v1"],
        downloadImage: async () => img1,
        downloadVideo: async () => {
          throw new VideoLimitError("duration", "视频时长过长");
        },
      })
    ).rejects.toBeInstanceOf(VideoLimitError);

    expect(existsSync(img1)).toBe(false);
  });

  test("getMediaUserErrorMessage returns message only for VideoLimitError", () => {
    expect(getMediaUserErrorMessage(new VideoLimitError("size", "视频过大"))).toBe("视频过大");
    expect(getMediaUserErrorMessage(new Error("boom"))).toBeUndefined();
    expect(getMediaUserErrorMessage("boom")).toBeUndefined();
  });
});
