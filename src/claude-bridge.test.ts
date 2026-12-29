import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAbortError } from "./agent-bridge";
import { ClaudeBridge } from "./claude-bridge";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nota-claude-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("ClaudeBridge AbortSignal", () => {
  it("rejects immediately when signal is already aborted", async () => {
    const dir = makeTempDir();
    const bridge = new ClaudeBridge({ bin: "non-existent-claude-bin", cwd: dir });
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
    // Use powershell Start-Sleep as a stand-in long-running child process on Windows,
    // or sleep on POSIX. ClaudeBridge passes extra args which we ignore via a small bun script.
    const fakeBin = join(dir, "fake-claude.cmd");
    const sleeper = join(dir, "sleep.ts");
    await Bun.write(sleeper, "await Bun.sleep(10_000);\n");
    await Bun.write(fakeBin, `@echo off\r\n"${process.execPath}" "${sleeper}"\r\n`);

    const bridge = new ClaudeBridge({
      bin: process.platform === "win32" ? fakeBin : process.execPath,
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

  it("isolates hashed prompt and settings files across instances sharing the same cwd", () => {
    const dir = makeTempDir();
    new ClaudeBridge({
      bin: "non-existent-claude-bin",
      cwd: dir,
      workspacePrompt: "Prompt A for main agent",
      allowedTools: ["Read", "Grep"],
    });
    new ClaudeBridge({
      bin: "non-existent-claude-bin",
      cwd: dir,
      workspacePrompt: "Prompt B for review script",
      allowedTools: ["Read", "Grep", "Bash(git log:*)"],
    });

    const files = readdirSync(join(dir, ".claude"));
    const promptFiles = files.filter((f) => f.startsWith("system-prompt-") && f.endsWith(".md"));
    const settingsFiles = files.filter((f) => f.startsWith("settings-") && f.endsWith(".json"));
    expect(promptFiles).toHaveLength(2);
    expect(settingsFiles).toHaveLength(2);
    expect(files).not.toContain("system-prompt.md");
    expect(files).not.toContain("settings.local.json");

    const contents = promptFiles.map((f) => readFileSync(join(dir, ".claude", f), "utf8"));
    expect(contents.some((c) => c.includes("Prompt A for main agent"))).toBe(true);
    expect(contents.some((c) => c.includes("Prompt B for review script"))).toBe(true);
  });
});
