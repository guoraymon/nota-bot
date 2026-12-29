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
});
