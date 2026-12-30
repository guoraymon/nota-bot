import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAbortError } from "./agent-bridge";
import { PiBridge } from "./pi-bridge";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nota-pi-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("PiBridge AbortSignal", () => {
  it("rejects immediately when signal is already aborted", async () => {
    const dir = makeTempDir();
    const bridge = new PiBridge({ bin: "non-existent-pi-bin", cwd: dir });
    const controller = new AbortController();
    controller.abort();

    let caught: unknown;
    try {
      await bridge.ask("s1", "hello", { signal: controller.signal });
    } catch (err) {
      caught = err;
    }
    expect(isAbortError(caught)).toBe(true);
  });

  it("kills running child process and rejects with AbortError when aborted mid-run", async () => {
    const dir = makeTempDir();
    const sleeper = join(dir, "sleep.ts");
    await Bun.write(sleeper, "await Bun.sleep(10_000);\n");

    let bin = process.execPath;
    if (process.platform === "win32") {
      const fakeBin = join(dir, "fake-pi.cmd");
      await Bun.write(fakeBin, `@echo off\r\n"${process.execPath}" "${sleeper}"\r\n`);
      bin = fakeBin;
    } else {
      const fakeBin = join(dir, "fake-pi.sh");
      await Bun.write(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${sleeper}"\n`);
      Bun.spawnSync(["chmod", "+x", fakeBin]);
      bin = fakeBin;
    }

    const bridge = new PiBridge({
      bin,
      cwd: dir,
      timeoutMs: 10_000,
    });
    const controller = new AbortController();
    const start = Date.now();
    const promise = bridge.ask("s2", "hello", { signal: controller.signal });

    setTimeout(() => controller.abort(), 150);

    let caught: unknown;
    try {
      await promise;
    } catch (err) {
      caught = err;
    }
    const elapsed = Date.now() - start;
    expect(isAbortError(caught)).toBe(true);
    expect(elapsed).toBeLessThan(3_000);
  });
});

describe("PiBridge vision cache key", () => {
  it("invalidates legacy raw-hash cache entries and reuses prompt-versioned cache entries", async () => {
    const dir = makeTempDir();
    const imgPath = join(dir, "sample.png");
    const countPath = join(dir, "vision-count.txt");
    const imgBytes = Buffer.from("fake-image-bytes");
    writeFileSync(imgPath, imgBytes);
    writeFileSync(countPath, "0");

    const legacyHash = createHash("sha256").update(imgBytes).digest("hex");
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(
      join(dir, ".pi", "vision-cache.json"),
      JSON.stringify({ [legacyHash]: "stale summary" }, null, 2) + "\n"
    );

    const fakeScript = join(dir, "fake-pi.ts");
    await Bun.write(
      fakeScript,
      [
        `import { readFileSync, writeFileSync } from "node:fs";`,
        `const args = process.argv.slice(2);`,
        `if (args.includes("--no-session")) {`,
        `  const count = Number(readFileSync(${JSON.stringify(countPath)}, "utf8")) + 1;`,
        `  writeFileSync(${JSON.stringify(countPath)}, String(count));`,
        `  process.stdout.write("fresh summary " + count);`,
        `} else {`,
        `  const stdinText = await new Response(Bun.stdin.stream()).text();`,
        `  process.stdout.write(stdinText);`,
        `}`,
      ].join("\n") + "\n"
    );

    let bin = process.execPath;
    if (process.platform === "win32") {
      const fakeBin = join(dir, "fake-pi.cmd");
      await Bun.write(fakeBin, `@echo off\r\n"${process.execPath}" "${fakeScript}" %*\r\n`);
      bin = fakeBin;
    } else {
      const fakeBin = join(dir, "fake-pi.sh");
      await Bun.write(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`);
      Bun.spawnSync(["chmod", "+x", fakeBin]);
      bin = fakeBin;
    }

    const bridge = new PiBridge({ bin, cwd: dir, timeoutMs: 10_000 });

    const firstReply = await bridge.ask("s-vis", "describe", { images: [imgPath] });
    expect(firstReply).toContain("fresh summary 1");
    expect(firstReply).not.toContain("stale summary");
    expect(readFileSync(countPath, "utf8")).toBe("1");

    const cache = JSON.parse(readFileSync(join(dir, ".pi", "vision-cache.json"), "utf8")) as Record<string, string>;
    expect(Object.keys(cache).some((k) => k.startsWith("v1:") && k.endsWith(legacyHash))).toBe(true);

    const secondReply = await bridge.ask("s-vis", "describe again", { images: [imgPath] });
    expect(secondReply).toContain("fresh summary 1");
    expect(readFileSync(countPath, "utf8")).toBe("1");
  });

  it("appends storyboard instructions for animated images with a distinct cache key and annotates mixed batches", async () => {
    const dir = makeTempDir();
    const staticPath = join(dir, "static.png");
    const sbPath = join(dir, "anim-storyboard-3x2-6f.png");
    const sharedBytes = Buffer.from("same-bytes-different-kind");
    writeFileSync(staticPath, sharedBytes);
    writeFileSync(sbPath, sharedBytes);

    const logPath = join(dir, "vision-stdin.jsonl");
    const fakeScript = join(dir, "fake-pi-sb.ts");
    await Bun.write(
      fakeScript,
      [
        `import { appendFileSync } from "node:fs";`,
        `const args = process.argv.slice(2);`,
        `const stdinText = await new Response(Bun.stdin.stream()).text();`,
        `if (args.includes("--no-session")) {`,
        `  appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ stdin: stdinText }) + "\\n");`,
        `  process.stdout.write("summary:" + stdinText.length);`,
        `} else {`,
        `  process.stdout.write(stdinText);`,
        `}`,
      ].join("\n") + "\n"
    );

    let bin = process.execPath;
    if (process.platform === "win32") {
      const fakeBin = join(dir, "fake-pi-sb.cmd");
      await Bun.write(fakeBin, `@echo off\r\n"${process.execPath}" "${fakeScript}" %*\r\n`);
      bin = fakeBin;
    } else {
      const fakeBin = join(dir, "fake-pi-sb.sh");
      await Bun.write(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`);
      Bun.spawnSync(["chmod", "+x", fakeBin]);
      bin = fakeBin;
    }

    const bridge = new PiBridge({ bin, cwd: dir, timeoutMs: 10_000 });

    // 1. Static image vs storyboard image with identical bytes produce distinct cache entries
    await bridge.ask("s-sb", "static", { images: [staticPath] });
    await bridge.ask("s-sb", "sb", { images: [sbPath] });
    // Repeat storyboard call hits cache
    await bridge.ask("s-sb", "sb again", { images: [sbPath] });

    // 2. Mixed batch annotates the 1-based index of the storyboard image
    await bridge.ask("s-sb", "mixed", { images: [staticPath, sbPath] });

    const calls = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { stdin: string }).stdin);

    expect(calls).toHaveLength(3);
    expect(calls[0]).not.toContain("分镜图");
    expect(calls[1]).toContain("3列×2行，共 6 帧");
    expect(calls[1]).toContain("从左到右、从上到下");
    expect(calls[2]).toContain("第 2 张：3列×2行，共 6 帧");
    expect(calls[2]).toContain("其余为静态图片");
  });

  it("includes time-range hints for single and multi-segment video storyboards", async () => {
    const dir = makeTempDir();
    const v1 = join(dir, "clip-p1-vstoryboard-2x4-8f-0s-30s.png");
    const v2 = join(dir, "clip-p2-vstoryboard-2x4-8f-30s-60s.png");
    writeFileSync(v1, Buffer.from("video-bytes-1"));
    writeFileSync(v2, Buffer.from("video-bytes-2"));

    const logPath = join(dir, "vision-video-stdin.jsonl");
    const fakeScript = join(dir, "fake-pi-vid.ts");
    await Bun.write(
      fakeScript,
      [
        `import { appendFileSync } from "node:fs";`,
        `const args = process.argv.slice(2);`,
        `const stdinText = await new Response(Bun.stdin.stream()).text();`,
        `if (args.includes("--no-session")) {`,
        `  appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ stdin: stdinText }) + "\\n");`,
        `  process.stdout.write("vid-summary:" + stdinText.length);`,
        `} else {`,
        `  process.stdout.write(stdinText);`,
        `}`,
      ].join("\n") + "\n"
    );

    let bin = process.execPath;
    if (process.platform === "win32") {
      const fakeBin = join(dir, "fake-pi-vid.cmd");
      await Bun.write(fakeBin, `@echo off\r\n"${process.execPath}" "${fakeScript}" %*\r\n`);
      bin = fakeBin;
    } else {
      const fakeBin = join(dir, "fake-pi-vid.sh");
      await Bun.write(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`);
      Bun.spawnSync(["chmod", "+x", fakeBin]);
      bin = fakeBin;
    }

    const bridge = new PiBridge({ bin, cwd: dir, timeoutMs: 10_000 });
    await bridge.ask("s-vid", "single video", { images: [v1] });
    await bridge.ask("s-vid", "multi video", { images: [v1, v2] });

    const calls = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { stdin: string }).stdin);

    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("短视频按时间均匀抽帧拼成的分镜图");
    expect(calls[0]).toContain("时间段 00:00–00:30，2列×4行，共 8 帧");
    expect(calls[1]).toContain("第 1 张：视频分镜图（时间段 00:00–00:30，2列×4行，共 8 帧）");
    expect(calls[1]).toContain("第 2 张：视频分镜图（时间段 00:30–01:00，2列×4行，共 8 帧）");
    expect(calls[1]).not.toContain("其余为静态图片");
  });

  it("supports public describeImages with a custom prompt and separate cache key", async () => {
    const dir = makeTempDir();
    const imgPath = join(dir, "zoom.png");
    writeFileSync(imgPath, Buffer.from("zoom-frame-bytes"));

    const logPath = join(dir, "vision-custom-stdin.jsonl");
    const fakeScript = join(dir, "fake-pi-custom.ts");
    await Bun.write(
      fakeScript,
      [
        `import { appendFileSync } from "node:fs";`,
        `const stdinText = await new Response(Bun.stdin.stream()).text();`,
        `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ stdin: stdinText }) + "\\n");`,
        `process.stdout.write("custom:" + stdinText.slice(0, 12));`,
      ].join("\n") + "\n"
    );

    let bin = process.execPath;
    if (process.platform === "win32") {
      const fakeBin = join(dir, "fake-pi-custom.cmd");
      await Bun.write(fakeBin, `@echo off\r\n"${process.execPath}" "${fakeScript}" %*\r\n`);
      bin = fakeBin;
    } else {
      const fakeBin = join(dir, "fake-pi-custom.sh");
      await Bun.write(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`);
      Bun.spawnSync(["chmod", "+x", fakeBin]);
      bin = fakeBin;
    }

    const bridge = new PiBridge({ bin, cwd: dir, timeoutMs: 10_000 });
    const out1 = await bridge.describeImages([imgPath]);
    const out2 = await bridge.describeImages([imgPath], { prompt: "只读取右上角报错码" });
    const out3 = await bridge.describeImages([imgPath], { prompt: "只读取右上角报错码" });

    expect(out2).toBe(out3);
    expect(out1).not.toBe(out2);

    const calls = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { stdin: string }).stdin);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toBe("只读取右上角报错码");
  });
});
