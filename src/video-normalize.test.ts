import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectImageFormat,
  formatClockTime,
  formatStoryboardTag,
  parseStoryboardInfo,
} from "./image-normalize";
import {
  detectVideoFormat,
  isVideoExtension,
  parseSrtToCompactText,
  planVideoStoryboards,
  saveNormalizedVideo,
  VideoLimitError,
} from "./video-normalize";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nota-vid-norm-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("video normalize helpers", () => {
  test("formatClockTime, formatStoryboardTag, and parseStoryboardInfo handle video tags", () => {
    expect(formatClockTime(0)).toBe("00:00");
    expect(formatClockTime(65.8)).toBe("01:05");
    expect(formatClockTime(3661)).toBe("1:01:01");

    const tag = formatStoryboardTag({
      kind: "video",
      cols: 2,
      rows: 4,
      frames: 8,
      startSec: 0,
      endSec: 30,
    });
    expect(tag).toBe("-vstoryboard-2x4-8f-0s-30s");
    expect(parseStoryboardInfo(`/tmp/clip${tag}.png`)).toEqual({
      kind: "video",
      cols: 2,
      rows: 4,
      frames: 8,
      startSec: 0,
      endSec: 30,
    });
    expect(parseStoryboardInfo("/tmp/bad-vstoryboard-2x4-8f-30s-10s.png")).toBeUndefined();
    expect(parseStoryboardInfo("/tmp/anim-storyboard-3x3-9f.png")).toEqual({
      cols: 3,
      rows: 3,
      frames: 9,
    });
  });

  test("detectVideoFormat and isVideoExtension recognize common containers", () => {
    expect(detectVideoFormat(new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]))).toBe("mp4");
    expect(detectVideoFormat(new Uint8Array([0, 0, 0, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20]))).toBe("mov");
    expect(
      detectVideoFormat(
        new Uint8Array([
          0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d,
        ])
      )
    ).toBe("webm");
    expect(detectVideoFormat(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]))).toBe("mkv");
    expect(detectVideoFormat(new TextEncoder().encode("RIFF\x00\x00\x00\x00AVI "))).toBe("avi");
    expect(detectVideoFormat(new TextEncoder().encode("FLV\x01\x05"))).toBe("flv");
    expect(detectVideoFormat(new TextEncoder().encode("<html>err</html>"))).toBe("unknown");

    expect(isVideoExtension("demo.MP4")).toBe(true);
    expect(isVideoExtension("https://cdn.example.com/a/b.webm?token=1")).toBe(true);
    expect(isVideoExtension("doc.pdf")).toBe(false);
  });

  test("parseSrtToCompactText strips tags, deduplicates consecutive lines, and truncates", () => {
    const srt = [
      "1",
      "00:00:01,000 --> 00:00:03,000",
      "<i>你好</i>",
      "",
      "2",
      "00:00:03,100 --> 00:00:04,500",
      "你好",
      "",
      "3",
      "00:00:05,000 --> 00:00:07,000",
      "{\\an8}点击登录按钮",
      "",
    ].join("\n");

    expect(parseSrtToCompactText(srt)).toBe("[00:01] 你好\n[00:05] 点击登录按钮");
    const long = parseSrtToCompactText(srt, 20);
    expect(long).toBeDefined();
    expect(long!.length).toBeLessThanOrEqual(20);
    expect(long!).toContain("截断");
  });

  test("planVideoStoryboards adapts sheet count and orientation layout", () => {
    expect(planVideoStoryboards(10, 0, 100)).toEqual([]);

    const zeroDur = planVideoStoryboards(0, 640, 360);
    expect(zeroDur).toHaveLength(1);
    expect(zeroDur[0]!.timestamps).toEqual([0]);

    const shortLandscape = planVideoStoryboards(8, 1280, 720);
    expect(shortLandscape).toHaveLength(1);
    expect(shortLandscape[0]!.cols).toBe(2);
    expect(shortLandscape[0]!.rows).toBe(4);
    expect(shortLandscape[0]!.timestamps).toHaveLength(8);

    const shortPortrait = planVideoStoryboards(20, 540, 960);
    expect(shortPortrait).toHaveLength(1);
    expect(shortPortrait[0]!.cols).toBe(4);
    expect(shortPortrait[0]!.rows).toBe(2);

    const shortSquare = planVideoStoryboards(20, 480, 480);
    expect(shortSquare).toHaveLength(1);
    expect(shortSquare[0]!.cols).toBe(3);
    expect(shortSquare[0]!.rows).toBe(3);
    expect(shortSquare[0]!.timestamps).toHaveLength(9);

    const medium = planVideoStoryboards(60, 1280, 720);
    expect(medium).toHaveLength(2);
    expect(medium[0]!.endSec).toBe(30);
    expect(medium[1]!.startSec).toBe(30);

    const long = planVideoStoryboards(150, 1280, 720);
    expect(long).toHaveLength(3);
    expect(long[2]!.endSec).toBe(150);
  });

  test("saveNormalizedVideo rejects empty and oversized payloads", async () => {
    const dir = makeTempDir();
    await expect(saveNormalizedVideo(new Uint8Array(0), { dir })).rejects.toThrow("empty");
    await expect(
      saveNormalizedVideo(new Uint8Array(1024), { dir, maxBytes: 512 })
    ).rejects.toBeInstanceOf(VideoLimitError);
  });
});

describe("saveNormalizedVideo end-to-end", () => {
  const hasFfmpeg = Boolean(Bun.which("ffmpeg") && Bun.which("ffprobe"));

  test("renders short MP4, multi-sheet MP4, rotated portrait MP4, embedded subtitles, and enforces duration limit", async () => {
    if (!hasFfmpeg) return;
    const dir = makeTempDir();

    // 1. 8s landscape MP4 -> 1 storyboard PNG, deterministic hash, no -raw leftover
    const mp4Short = join(dir, "short.mp4");
    Bun.spawnSync([
      "ffmpeg", "-y", "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=duration=8:size=320x180:rate=15",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      mp4Short,
    ]);
    const shortBytes = new Uint8Array(readFileSync(mp4Short));
    const resA = await saveNormalizedVideo(shortBytes, { dir, contentType: "video/mp4" });
    const resB = await saveNormalizedVideo(shortBytes, { dir, contentType: "video/mp4" });
    expect(resA.imagePaths).toHaveLength(1);
    expect(parseStoryboardInfo(resA.imagePaths[0]!)).toEqual({
      kind: "video",
      cols: 2,
      rows: 4,
      frames: 8,
      startSec: 0,
      endSec: 8,
    });
    expect(detectImageFormat(new Uint8Array(readFileSync(resA.imagePaths[0]!)))).toBe("png");
    const hA = createHash("sha256").update(readFileSync(resA.imagePaths[0]!)).digest("hex");
    const hB = createHash("sha256").update(readFileSync(resB.imagePaths[0]!)).digest("hex");
    expect(hA).toBe(hB);

    // 2. Duration limit rejection
    let durationErr: unknown;
    try {
      await saveNormalizedVideo(shortBytes, { dir, maxDurationSec: 3 });
    } catch (err) {
      durationErr = err;
    }
    expect(durationErr).toBeInstanceOf(VideoLimitError);
    expect((durationErr as VideoLimitError).reason).toBe("duration");

    // 3. 45s MP4 -> 2 storyboard PNGs
    const mp445 = join(dir, "mid.mp4");
    Bun.spawnSync([
      "ffmpeg", "-y", "-v", "error",
      "-f", "lavfi", "-i", "color=c=blue:s=320x180:d=45:r=5",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      mp445,
    ]);
    const res45 = await saveNormalizedVideo(new Uint8Array(readFileSync(mp445)), {
      dir,
      contentType: "video/mp4",
    });
    expect(res45.imagePaths).toHaveLength(2);
    expect(parseStoryboardInfo(res45.imagePaths[0]!)).toMatchObject({
      kind: "video",
      startSec: 0,
      endSec: 23,
    });
    expect(parseStoryboardInfo(res45.imagePaths[1]!)).toMatchObject({
      kind: "video",
      startSec: 23,
      endSec: 45,
    });

    // 4. Rotated portrait MP4 -> portrait 4x2 layout
    const mp4Rot = join(dir, "rot.mp4");
    Bun.spawnSync([
      "ffmpeg", "-y", "-v", "error",
      "-display_rotation", "90",
      "-f", "lavfi", "-i", "testsrc2=duration=6:size=320x180:rate=10",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      mp4Rot,
    ]);
    // Note: -display_rotation is an input option in ffmpeg; re-mux with side data via copy or test fallback
    const rotCheck = Bun.spawnSync([
      "ffprobe", "-v", "error", "-show_streams", "-of", "json", mp4Rot,
    ]);
    const rotStream = (JSON.parse(rotCheck.stdout.toString()) as { streams?: Array<{ side_data_list?: Array<{ rotation?: number }> }> }).streams?.[0];
    if (rotStream?.side_data_list?.some((d) => Math.abs(Math.round(d.rotation ?? 0)) % 180 === 90)) {
      const resRot = await saveNormalizedVideo(new Uint8Array(readFileSync(mp4Rot)), { dir });
      expect(parseStoryboardInfo(resRot.imagePaths[0]!)).toMatchObject({
        kind: "video",
        cols: 4,
        rows: 2,
      });
    }

    // 5. MP4 with embedded soft subtitle (mov_text)
    const srtFile = join(dir, "sub.srt");
    writeFileSync(srtFile, "1\n00:00:00,500 --> 00:00:03,000\n报错提示测试\n\n", "utf8");
    const mp4Sub = join(dir, "sub.mp4");
    Bun.spawnSync([
      "ffmpeg", "-y", "-v", "error",
      "-i", mp4Short,
      "-i", srtFile,
      "-c:v", "copy", "-c:s", "mov_text",
      mp4Sub,
    ]);
    const resSub = await saveNormalizedVideo(new Uint8Array(readFileSync(mp4Sub)), {
      dir,
      contentType: "video/mp4",
    });
    expect(resSub.imagePaths).toHaveLength(1);
    expect(resSub.subtitleText).toContain("[00:00] 报错提示测试");

    expect(readdirSync(dir).some((name) => name.includes("-raw"))).toBe(false);
  });
});
