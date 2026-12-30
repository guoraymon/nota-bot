import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectImageFormat,
  formatStoryboardTag,
  parseStoryboardInfo,
  planStoryboardLayout,
  sampleFrameIndices,
  saveNormalizedImage,
} from "./image-normalize";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nota-img-norm-"));
  tempDirs.push(dir);
  return dir;
}

function probeDimensions(filePath: string): { width: number; height: number } {
  const res = Bun.spawnSync([
    "ffprobe",
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=width,height",
    "-of",
    "json",
    filePath,
  ]);
  const parsed = JSON.parse(res.stdout.toString()) as {
    streams?: Array<{ width: number; height: number }>;
  };
  return {
    width: parsed.streams![0]!.width,
    height: parsed.streams![0]!.height,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("storyboard planning helpers", () => {
  test("sampleFrameIndices handles single frame, exact count, and uniform spacing", () => {
    expect(sampleFrameIndices(0, 5)).toEqual([]);
    expect(sampleFrameIndices(1, 5)).toEqual([0]);
    expect(sampleFrameIndices(5, 1)).toEqual([0]);
    expect(sampleFrameIndices(4, 4)).toEqual([0, 1, 2, 3]);
    expect(sampleFrameIndices(10, 8)).toEqual([0, 1, 3, 4, 5, 6, 8, 9]);
    const sampled100 = sampleFrameIndices(100, 9);
    expect(sampled100[0]).toBe(0);
    expect(sampled100[sampled100.length - 1]).toBe(99);
    expect(sampled100).toHaveLength(9);
  });

  test("planStoryboardLayout chooses adaptive grids and caps composite side without upscaling", () => {
    expect(planStoryboardLayout(1, 200, 200)).toBeUndefined();
    expect(planStoryboardLayout(5, 0, 200)).toBeUndefined();

    expect(planStoryboardLayout(2, 160, 100)).toMatchObject({ cols: 1, rows: 2 });
    expect(planStoryboardLayout(2, 100, 160)).toMatchObject({ cols: 2, rows: 1 });
    expect(planStoryboardLayout(3, 180, 100)).toMatchObject({ cols: 1, rows: 3 });
    expect(planStoryboardLayout(3, 100, 100)).toMatchObject({ cols: 3, rows: 1 });
    expect(planStoryboardLayout(4, 160, 120)).toMatchObject({ cols: 2, rows: 2 });
    expect(planStoryboardLayout(5, 160, 100)).toMatchObject({ cols: 2, rows: 3 });
    expect(planStoryboardLayout(6, 100, 160)).toMatchObject({ cols: 3, rows: 2 });

    const portrait = planStoryboardLayout(20, 540, 960)!;
    expect(portrait.cols).toBe(4);
    expect(portrait.rows).toBe(2);
    expect(portrait.frameIndices).toHaveLength(8);
    expect(portrait.cols * portrait.tileWidth + (portrait.cols - 1) * 6 + 12).toBeLessThanOrEqual(1920);
    expect(portrait.rows * portrait.tileHeight + (portrait.rows - 1) * 6 + 12).toBeLessThanOrEqual(1920);

    const landscape = planStoryboardLayout(20, 1280, 720)!;
    expect(landscape.cols).toBe(2);
    expect(landscape.rows).toBe(4);
    expect(landscape.frameIndices).toHaveLength(8);
    expect(landscape.cols * landscape.tileWidth + (landscape.cols - 1) * 6 + 12).toBeLessThanOrEqual(1920);
    expect(landscape.rows * landscape.tileHeight + (landscape.rows - 1) * 6 + 12).toBeLessThanOrEqual(1920);

    const smallSquare = planStoryboardLayout(12, 240, 240)!;
    expect(smallSquare.cols).toBe(3);
    expect(smallSquare.rows).toBe(3);
    expect(smallSquare.frameIndices).toHaveLength(9);
    expect(smallSquare.tileWidth).toBe(240);
    expect(smallSquare.tileHeight).toBe(240);

    const hugeSquare = planStoryboardLayout(12, 2000, 2000)!;
    expect(hugeSquare.cols).toBe(3);
    expect(hugeSquare.rows).toBe(3);
    expect(hugeSquare.cols * hugeSquare.tileWidth + (hugeSquare.cols - 1) * 6 + 12).toBeLessThanOrEqual(1920);
    expect(hugeSquare.rows * hugeSquare.tileHeight + (hugeSquare.rows - 1) * 6 + 12).toBeLessThanOrEqual(1920);
  });

  test("formatStoryboardTag and parseStoryboardInfo round-trip cleanly", () => {
    const tag = formatStoryboardTag({ cols: 3, rows: 3, frames: 9 });
    expect(tag).toBe("-storyboard-3x3-9f");
    expect(parseStoryboardInfo(`/tmp/abc${tag}.png`)).toEqual({ cols: 3, rows: 3, frames: 9 });
    expect(parseStoryboardInfo("/tmp/static.png")).toBeUndefined();
    expect(parseStoryboardInfo("/tmp/bad-storyboard-0x3-2f.png")).toBeUndefined();
  });
});

describe("saveNormalizedImage animated storyboards", () => {
  const hasFfmpeg = Boolean(Bun.which("ffmpeg") && Bun.which("ffprobe"));

  test("renders multi-frame GIF/APNG/WebP to deterministic storyboard PNGs and keeps 1-frame GIF static", async () => {
    if (!hasFfmpeg) return;
    const dir = makeTempDir();

    // 1. 1-frame GIF stays plain .png
    const gif1 = join(dir, "one.gif");
    Bun.spawnSync([
      "ffmpeg", "-y", "-v", "error", "-f", "lavfi",
      "-i", "testsrc=duration=0.1:size=100x100:rate=10", "-frames:v", "1", gif1,
    ]);
    const out1 = await saveNormalizedImage(new Uint8Array(readFileSync(gif1)), {
      dir,
      contentType: "image/gif",
    });
    expect(out1.endsWith(".png")).toBe(true);
    expect(parseStoryboardInfo(out1)).toBeUndefined();
    expect(detectImageFormat(new Uint8Array(readFileSync(out1)))).toBe("png");

    // 2. 10-frame landscape GIF -> 2x4 storyboard with 8 frames, deterministic hash, no -raw leftover
    const gif10 = join(dir, "ten.gif");
    Bun.spawnSync([
      "ffmpeg", "-y", "-v", "error", "-f", "lavfi",
      "-i", "testsrc=duration=1:size=160x100:rate=10", gif10,
    ]);
    const gif10Bytes = new Uint8Array(readFileSync(gif10));
    const sbA = await saveNormalizedImage(gif10Bytes, { dir, contentType: "image/gif" });
    const sbB = await saveNormalizedImage(gif10Bytes, { dir, contentType: "image/gif" });
    expect(parseStoryboardInfo(sbA)).toEqual({ cols: 2, rows: 4, frames: 8 });
    expect(detectImageFormat(new Uint8Array(readFileSync(sbA)))).toBe("png");
    expect(probeDimensions(sbA)).toEqual({
      width: 2 * 160 + 6 + 12,
      height: 4 * 100 + 3 * 6 + 12,
    });
    const hashA = createHash("sha256").update(readFileSync(sbA)).digest("hex");
    const hashB = createHash("sha256").update(readFileSync(sbB)).digest("hex");
    expect(hashA).toBe(hashB);

    // 3. Transparent 6-frame GIF -> 3x2 storyboard PNG
    const transGif = join(dir, "trans.gif");
    Bun.spawnSync([
      "ffmpeg", "-y", "-v", "error", "-f", "lavfi",
      "-i", "color=c=black@0.0:s=120x120:d=0.6:r=10,format=rgba,drawbox=x=20:y=30:w=40:h=40:color=red@1.0:t=fill",
      "-vf", "split[s0][s1];[s0]palettegen=reserve_transparent=1[p];[s1][p]paletteuse=alpha_threshold=128",
      transGif,
    ]);
    const sbTrans = await saveNormalizedImage(new Uint8Array(readFileSync(transGif)), {
      dir,
      contentType: "image/gif",
    });
    expect(parseStoryboardInfo(sbTrans)).toEqual({ cols: 3, rows: 2, frames: 6 });
    expect(detectImageFormat(new Uint8Array(readFileSync(sbTrans)))).toBe("png");

    // 4. 6-frame APNG -> 2x3 storyboard PNG
    const apng6 = join(dir, "six.apng");
    Bun.spawnSync([
      "ffmpeg", "-y", "-v", "error", "-f", "lavfi",
      "-i", "testsrc=duration=0.6:size=160x120:rate=10", "-f", "apng", apng6,
    ]);
    const sbApng = await saveNormalizedImage(new Uint8Array(readFileSync(apng6)), {
      dir,
      contentType: "image/apng",
    });
    expect(parseStoryboardInfo(sbApng)).toEqual({ cols: 2, rows: 3, frames: 6 });
    expect(detectImageFormat(new Uint8Array(readFileSync(sbApng)))).toBe("png");

    // 5. 6-frame animated WebP -> 2x3 storyboard PNG
    const webp6 = join(dir, "six.webp");
    Bun.spawnSync([
      "ffmpeg", "-y", "-v", "error", "-f", "lavfi",
      "-i", "testsrc=duration=0.6:size=160x120:rate=10", "-c:v", "libwebp_anim", webp6,
    ]);
    const sbWebp = await saveNormalizedImage(new Uint8Array(readFileSync(webp6)), {
      dir,
      contentType: "image/webp",
    });
    expect(parseStoryboardInfo(sbWebp)).toEqual({ cols: 2, rows: 3, frames: 6 });
    expect(detectImageFormat(new Uint8Array(readFileSync(sbWebp)))).toBe("png");

    expect(readdirSync(dir).some((name) => name.includes("-raw"))).toBe(false);
  });
});
