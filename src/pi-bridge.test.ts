import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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
