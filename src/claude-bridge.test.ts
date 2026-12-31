import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { isAbortError, TaskExecutionError, type AgentRunMetrics } from "./agent-bridge";
import {
  ClaudeBridge,
  deriveBuiltinTools,
  deriveDenyTools,
  parseClaudeJsonOutput,
  resolveClaudeSandboxCwd,
} from "./claude-bridge";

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

async function writeFakeClaude(dir: string, name: string, scriptBody: string): Promise<string> {
  const scriptPath = join(dir, `${name}.ts`);
  await Bun.write(scriptPath, scriptBody);
  if (process.platform === "win32") {
    const cmdPath = join(dir, `${name}.cmd`);
    await Bun.write(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
    return cmdPath;
  }
  const shPath = join(dir, `${name}.sh`);
  await Bun.write(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`);
  Bun.spawnSync(["chmod", "+x", shPath]);
  return shPath;
}

describe("ClaudeBridge TaskExecutionError classification", () => {
  it("throws max_turns on non-zero exit with reached max turns message and keeps session uninitialized", async () => {
    const dir = makeTempDir();
    const fakeBin = await writeFakeClaude(
      dir,
      "fake-max-turns-nonzero",
      `process.stderr.write("Error: Reached max turns (30)\\n"); process.exit(1);\n`
    );
    const bridge = new ClaudeBridge({ bin: fakeBin, cwd: dir, timeoutMs: 10_000 });

    let caught: unknown;
    try {
      await bridge.ask("s-max-1", "find something");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(TaskExecutionError);
    expect((caught as TaskExecutionError).kind).toBe("max_turns");
    const sessions = JSON.parse(readFileSync(join(dir, ".claude", "sessions.json"), "utf8"));
    expect(sessions["s-max-1"].initialized).toBe(false);
  });

  it("throws max_turns on exit 0 with stdout 'Error: Reached max turns' and keeps session uninitialized", async () => {
    const dir = makeTempDir();
    const fakeBin = await writeFakeClaude(
      dir,
      "fake-max-turns-zero",
      `process.stdout.write("Error: Reached max turns (30)\\n"); process.exit(0);\n`
    );
    const bridge = new ClaudeBridge({ bin: fakeBin, cwd: dir, timeoutMs: 10_000 });

    let caught: unknown;
    try {
      await bridge.ask("s-max-2", "find something");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(TaskExecutionError);
    expect((caught as TaskExecutionError).kind).toBe("max_turns");
    const sessions = JSON.parse(readFileSync(join(dir, ".claude", "sessions.json"), "utf8"));
    expect(sessions["s-max-2"].initialized).toBe(false);
  });

  it("throws timeout when subprocess exceeds timeoutMs", async () => {
    const dir = makeTempDir();
    const fakeBin = await writeFakeClaude(dir, "fake-timeout", "await Bun.sleep(10_000);\n");
    const bridge = new ClaudeBridge({ bin: fakeBin, cwd: dir, timeoutMs: 150 });

    let caught: unknown;
    try {
      await bridge.ask("s-timeout", "slow query");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(TaskExecutionError);
    expect((caught as TaskExecutionError).kind).toBe("timeout");
  });

  it("throws cli_error on generic non-zero exit", async () => {
    const dir = makeTempDir();
    const fakeBin = await writeFakeClaude(
      dir,
      "fake-cli-err",
      `process.stderr.write("unexpected crash\\n"); process.exit(2);\n`
    );
    const bridge = new ClaudeBridge({ bin: fakeBin, cwd: dir, timeoutMs: 10_000 });

    let caught: unknown;
    try {
      await bridge.ask("s-err", "bad query");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(TaskExecutionError);
    expect((caught as TaskExecutionError).kind).toBe("cli_error");
  });

  it("includes read-only git -C patterns in default --allowedTools", async () => {
    const dir = makeTempDir();
    const fakeBin = await writeFakeClaude(
      dir,
      "fake-args",
      `process.stdout.write(process.argv.slice(2).join("\\n"));\n`
    );
    const bridge = new ClaudeBridge({ bin: fakeBin, cwd: dir, timeoutMs: 10_000 });

    const output = await bridge.ask("s-args", "check args");
    const args = output.split(/\r?\n/);
    const idx = args.indexOf("--allowedTools");
    expect(idx).toBeGreaterThanOrEqual(0);
    const allowed = args[idx + 1] ?? "";
    for (const pattern of [
      "Bash(git -C * status*)",
      "Bash(git -C * log*)",
      "Bash(git -C * diff*)",
      "Bash(git -C * show*)",
      "Bash(git -C * branch*)",
    ]) {
      expect(allowed).toContain(pattern);
    }
  });

  it("passes --add-dir and refined image instruction when images are provided", async () => {
    const dir = makeTempDir();
    const imgDir = makeTempDir();
    const imgPath = join(imgDir, "ui.png");
    writeFileSync(imgPath, "png-bytes");

    const fakeBin = await writeFakeClaude(
      dir,
      "fake-images",
      `const stdinText = await new Response(Bun.stdin.stream()).text();\nprocess.stdout.write(JSON.stringify({ args: process.argv.slice(2), stdin: stdinText }));\n`
    );
    const bridge = new ClaudeBridge({ bin: fakeBin, cwd: dir, timeoutMs: 10_000 });

    const raw = await bridge.ask("s-img", "check this screenshot", { images: [imgPath] });
    const parsed = JSON.parse(raw) as { args: string[]; stdin: string };
    const addDirIdx = parsed.args.indexOf("--add-dir");
    expect(addDirIdx).toBeGreaterThanOrEqual(0);
    expect(parsed.args[addDirIdx + 1]).toBe(dirname(resolve(imgPath)));
    expect(parsed.stdin).toContain(
      "优先依据问题描述中的文字线索排查；仅当文字线索不足、需要核对界面细节/报错原文/关键数值时再使用 Read 工具查看原图（若包含无关表情包请忽略）"
    );
    expect(parsed.stdin).toContain(resolve(imgPath));
  });

  it("annotates storyboard images with layout and frame order while keeping static paths plain", async () => {
    const dir = makeTempDir();
    const imgDir = makeTempDir();
    const staticPath = join(imgDir, "ui.png");
    const sbPath = join(imgDir, "repro-storyboard-2x4-8f.png");
    writeFileSync(staticPath, "png-bytes");
    writeFileSync(sbPath, "sb-bytes");

    const fakeBin = await writeFakeClaude(
      dir,
      "fake-sb-images",
      `const stdinText = await new Response(Bun.stdin.stream()).text();\nprocess.stdout.write(stdinText);\n`
    );
    const bridge = new ClaudeBridge({ bin: fakeBin, cwd: dir, timeoutMs: 10_000 });

    const out = await bridge.ask("s-sb-img", "check repro", { images: [staticPath, sbPath] });
    expect(out).toContain(`- ${resolve(staticPath)}\n`);
    expect(out).toContain(
      `- ${resolve(sbPath)}（动图分镜图：2列×4行共 8 帧，按从左到右、从上到下为时间顺序）`
    );
  });

  it("annotates video storyboard images with time ranges", async () => {
    const dir = makeTempDir();
    const imgDir = makeTempDir();
    const staticPath = join(imgDir, "ui.png");
    const animPath = join(imgDir, "anim-storyboard-3x3-9f.png");
    const videoPath = join(imgDir, "clip-vstoryboard-2x4-8f-30s-60s.png");
    writeFileSync(staticPath, "png-bytes");
    writeFileSync(animPath, "anim-bytes");
    writeFileSync(videoPath, "vid-bytes");

    const fakeBin = await writeFakeClaude(
      dir,
      "fake-vsb-images",
      `const stdinText = await new Response(Bun.stdin.stream()).text();\nprocess.stdout.write(stdinText);\n`
    );
    const bridge = new ClaudeBridge({ bin: fakeBin, cwd: dir, timeoutMs: 10_000 });

    const out = await bridge.ask("s-vsb-img", "check video", {
      images: [staticPath, animPath, videoPath],
    });
    expect(out).toContain(`- ${resolve(staticPath)}\n`);
    expect(out).toContain(
      `- ${resolve(animPath)}（动图分镜图：3列×3行共 9 帧，按从左到右、从上到下为时间顺序）`
    );
    expect(out).toContain(
      `- ${resolve(videoPath)}（视频分镜图 00:30–01:00：2列×4行共 8 帧，按从左到右、从上到下为时间顺序）`
    );
  });
});

describe("ClaudeBridge lean startup flags", () => {
  it("derives unique built-in tool names from allowedTools rules", () => {
    expect(
      deriveBuiltinTools([
        "Read",
        "Grep",
        "Glob",
        "Bash(git log:*)",
        "Bash(git -C * status*)",
        "mcp__foo__bar",
      ])
    ).toEqual(["Read", "Grep", "Glob", "Bash"]);
    expect(deriveBuiltinTools(["Read", "Grep", "Glob"])).toEqual(["Read", "Grep", "Glob"]);
  });

  it("passes isolation flags and scoped --tools for default, custom, and bare calls", async () => {
    const dir = makeTempDir();
    const fakeBin = await writeFakeClaude(
      dir,
      "fake-lean-args",
      `process.stdout.write(JSON.stringify(process.argv.slice(2)));\n`
    );
    const bridge = new ClaudeBridge({ bin: fakeBin, cwd: dir, timeoutMs: 10_000 });

    const defaultArgs = JSON.parse(await bridge.ask("s-def", "hello")) as string[];
    expect(defaultArgs).toContain("--disable-slash-commands");
    expect(defaultArgs).toContain("--strict-mcp-config");
    expect(defaultArgs[defaultArgs.indexOf("--setting-sources") + 1]).toBe("user");
    expect(defaultArgs[defaultArgs.indexOf("--tools") + 1]).toBe("Read,Grep,Glob,Bash");

    const customArgs = JSON.parse(
      await bridge.ask("s-custom", "review", { allowedTools: ["Read", "Grep", "Glob"] })
    ) as string[];
    expect(customArgs[customArgs.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");

    const bareArgs = JSON.parse(await bridge.ask("s-bare", "judge", { bare: true })) as string[];
    expect(bareArgs).toContain("--disable-slash-commands");
    expect(bareArgs).toContain("--strict-mcp-config");
    expect(bareArgs[bareArgs.indexOf("--setting-sources") + 1]).toBe("user");
    const toolsIdx = bareArgs.indexOf("--tools");
    expect(toolsIdx).toBeGreaterThanOrEqual(0);
    expect(bareArgs[toolsIdx + 1]).toBe("");
    expect(defaultArgs[defaultArgs.indexOf("--output-format") + 1]).toBe("json");
    expect(defaultArgs[defaultArgs.indexOf("--effort") + 1]).toBe("medium");
    expect(defaultArgs).not.toContain("--max-budget-usd");
    expect(bareArgs[bareArgs.indexOf("--output-format") + 1]).toBe("json");
    expect(bareArgs).not.toContain("--effort");
  });

  it("passes configured --effort for normal calls and omits it in bare mode", async () => {
    const dir = makeTempDir();
    const fakeBin = await writeFakeClaude(
      dir,
      "fake-effort-args",
      `process.stdout.write(JSON.stringify(process.argv.slice(2)));\n`
    );
    const bridge = new ClaudeBridge({
      bin: fakeBin,
      cwd: dir,
      timeoutMs: 10_000,
      effort: "high",
    });

    const args = JSON.parse(await bridge.ask("s-effort-args", "check")) as string[];
    const idx = args.indexOf("--effort");
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe("high");

    const bareArgs = JSON.parse(
      await bridge.ask("s-effort-bare", "judge", { bare: true })
    ) as string[];
    expect(bareArgs).not.toContain("--effort");
  });

  it("passes --max-budget-usd only when configured and not in bare mode", async () => {
    const dir = makeTempDir();
    const fakeBin = await writeFakeClaude(
      dir,
      "fake-budget-args",
      `process.stdout.write(JSON.stringify(process.argv.slice(2)));\n`
    );
    const bridge = new ClaudeBridge({
      bin: fakeBin,
      cwd: dir,
      timeoutMs: 10_000,
      maxBudgetUsd: 1.5,
    });

    const args = JSON.parse(await bridge.ask("s-bud-args", "check")) as string[];
    const idx = args.indexOf("--max-budget-usd");
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe("1.5");

    const bareArgs = JSON.parse(await bridge.ask("s-bud-bare", "judge", { bare: true })) as string[];
    expect(bareArgs).not.toContain("--max-budget-usd");
  });

  it("derives deny tools by excluding explicitly allowed builtin bases", () => {
    expect(deriveDenyTools(["Read", "Grep", "Glob", "Bash(git log:*)"])).toEqual([
      "Edit",
      "Write",
      "NotebookEdit",
      "WebFetch",
      "WebSearch",
    ]);
    expect(deriveDenyTools(["WebSearch", "WebFetch"])).toEqual([
      "Bash",
      "Edit",
      "Write",
      "NotebookEdit",
    ]);
    expect(deriveDenyTools(["WebSearch"])).toEqual([
      "Bash",
      "Edit",
      "Write",
      "NotebookEdit",
      "WebFetch",
    ]);
  });

  it("allows WebSearch/WebFetch without weakening other denies when explicitly opted in", async () => {
    const dir = makeTempDir();
    const fakeBin = await writeFakeClaude(
      dir,
      "fake-web-args",
      `process.stdout.write(JSON.stringify(process.argv.slice(2)));\n`
    );
    const bridge = new ClaudeBridge({
      bin: fakeBin,
      cwd: dir,
      timeoutMs: 10_000,
      allowedTools: ["WebSearch", "WebFetch"],
    });

    const settingsFile = readdirSync(join(dir, ".claude")).find(
      (f) => f.startsWith("settings-") && f.endsWith(".json")
    );
    expect(settingsFile).toBeDefined();
    const settings = JSON.parse(readFileSync(join(dir, ".claude", settingsFile!), "utf8")) as {
      permissions: { deny: string[] };
    };
    expect(settings.permissions.deny).not.toContain("WebSearch");
    expect(settings.permissions.deny).not.toContain("WebFetch");
    expect(settings.permissions.deny).toContain("Bash");
    expect(settings.permissions.deny).toContain("Edit");
    expect(settings.permissions.deny).toContain("Write");
    expect(settings.permissions.deny).toContain("NotebookEdit");

    const defaultArgs = JSON.parse(await bridge.ask("s-web-default", "search")) as string[];
    expect(defaultArgs[defaultArgs.indexOf("--tools") + 1]).toBe("WebSearch,WebFetch");
    expect(defaultArgs[defaultArgs.indexOf("--allowedTools") + 1]).toBe("WebSearch,WebFetch");
    expect(defaultArgs[defaultArgs.indexOf("--disallowedTools") + 1]).toBe(
      "Bash,Edit,Write,NotebookEdit"
    );

    const searchOnlyDir = makeTempDir();
    const searchOnlyBin = await writeFakeClaude(
      searchOnlyDir,
      "fake-web-search-only",
      `process.stdout.write(JSON.stringify(process.argv.slice(2)));\n`
    );
    const searchOnlyBridge = new ClaudeBridge({
      bin: searchOnlyBin,
      cwd: searchOnlyDir,
      timeoutMs: 10_000,
      allowedTools: ["WebSearch", "WebFetch"],
    });
    const overrideArgs = JSON.parse(
      await searchOnlyBridge.ask("s-web-search", "search", {
        allowedTools: ["WebSearch"],
        ephemeral: true,
      })
    ) as string[];
    expect(overrideArgs[overrideArgs.indexOf("--tools") + 1]).toBe("WebSearch");
    expect(overrideArgs[overrideArgs.indexOf("--allowedTools") + 1]).toBe("WebSearch");
    expect(overrideArgs[overrideArgs.indexOf("--disallowedTools") + 1]).toBe(
      "Bash,Edit,Write,NotebookEdit,WebFetch"
    );
    expect(readdirSync(join(searchOnlyDir, ".claude"))).not.toContain("sessions.json");
  });
});

describe("ClaudeBridge JSON output parsing", () => {
  it("extracts structured result even when preceded by a stray stdout warning line", () => {
    const raw = [
      "[claude-code:unrecognized_model] warning",
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "found in Foo.php:12",
        num_turns: 4,
        total_cost_usd: 0.42,
      }),
    ].join("\n");
    expect(parseClaudeJsonOutput(raw)).toEqual({
      result: "found in Foo.php:12",
      subtype: "success",
      isError: false,
      numTurns: 4,
      costUsd: 0.42,
      errors: undefined,
    });
  });

  it("returns result text, reports metrics, and marks session initialized on success JSON", async () => {
    const dir = makeTempDir();
    const fakeBin = await writeFakeClaude(
      dir,
      "fake-json-ok",
      `process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "found in Foo.php", num_turns: 4, total_cost_usd: 0.42 }));\n`
    );
    const bridge = new ClaudeBridge({ bin: fakeBin, cwd: dir, timeoutMs: 10_000 });
    let captured: AgentRunMetrics | undefined;

    const reply = await bridge.ask("s-json-ok", "find foo", {
      onRunMetrics: (m) => {
        captured = m;
      },
    });
    expect(reply).toBe("found in Foo.php");
    expect(captured).toEqual({ numTurns: 4, costUsd: 0.42, subtype: "success" });

    const sessions = JSON.parse(readFileSync(join(dir, ".claude", "sessions.json"), "utf8"));
    expect(sessions["s-json-ok"].initialized).toBe(true);
  });

  it("throws max_turns on JSON error_max_turns with exit 0 and keeps session uninitialized", async () => {
    const dir = makeTempDir();
    const fakeBin = await writeFakeClaude(
      dir,
      "fake-json-max-turns",
      `process.stdout.write(JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: false, num_turns: 31, total_cost_usd: 2.5, errors: ["Reached max turns (30)"] }));\n`
    );
    const bridge = new ClaudeBridge({ bin: fakeBin, cwd: dir, timeoutMs: 10_000 });
    let captured: AgentRunMetrics | undefined;

    let caught: unknown;
    try {
      await bridge.ask("s-json-max-turns", "find loop", {
        onRunMetrics: (m) => {
          captured = m;
        },
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(TaskExecutionError);
    expect((caught as TaskExecutionError).kind).toBe("max_turns");
    expect((caught as TaskExecutionError).metrics).toEqual({
      numTurns: 31,
      costUsd: 2.5,
      subtype: "error_max_turns",
    });
    expect(captured).toEqual({ numTurns: 31, costUsd: 2.5, subtype: "error_max_turns" });
    const sessions = JSON.parse(readFileSync(join(dir, ".claude", "sessions.json"), "utf8"));
    expect(sessions["s-json-max-turns"].initialized).toBe(false);
  });

  it("throws max_budget on JSON error_max_budget_usd with exit 0 and keeps session uninitialized", async () => {
    const dir = makeTempDir();
    const fakeBin = await writeFakeClaude(
      dir,
      "fake-json-max-budget",
      `process.stdout.write(JSON.stringify({ type: "result", subtype: "error_max_budget_usd", is_error: false, num_turns: 12, total_cost_usd: 1.5 }));\n`
    );
    const bridge = new ClaudeBridge({ bin: fakeBin, cwd: dir, timeoutMs: 10_000 });
    let captured: AgentRunMetrics | undefined;

    let caught: unknown;
    try {
      await bridge.ask("s-json-max-budget", "expensive query", {
        onRunMetrics: (m) => {
          captured = m;
        },
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(TaskExecutionError);
    expect((caught as TaskExecutionError).kind).toBe("max_budget");
    expect(captured).toEqual({ numTurns: 12, costUsd: 1.5, subtype: "error_max_budget_usd" });
    const sessions = JSON.parse(readFileSync(join(dir, ".claude", "sessions.json"), "utf8"));
    expect(sessions["s-json-max-budget"].initialized).toBe(false);
  });
});

describe("ClaudeBridge sandbox cwd isolation", () => {
  it("runs default calls in .claude/sandbox with GIT_CEILING_DIRECTORIES and keeps explicit cwd untouched", async () => {
    const dir = makeTempDir();
    const customCwd = makeTempDir();
    const fakeBin = await writeFakeClaude(
      dir,
      "fake-cwd-check",
      `process.stdout.write(JSON.stringify({ cwd: process.cwd(), ceiling: process.env.GIT_CEILING_DIRECTORIES ?? "" }));\n`
    );
    const bridge = new ClaudeBridge({ bin: fakeBin, cwd: dir, timeoutMs: 10_000 });

    const sandboxOut = JSON.parse(await bridge.ask("s-sandbox", "check")) as {
      cwd: string;
      ceiling: string;
    };
    const expectedSandbox = resolveClaudeSandboxCwd(dir);
    expect(sandboxOut.cwd).toBe(expectedSandbox);
    expect(sandboxOut.cwd).not.toBe(resolve(dir));
    const ceilingParts = sandboxOut.ceiling.split(delimiter);
    expect(ceilingParts).toContain(join(resolve(dir), ".claude"));
    expect(ceilingParts).toContain(resolve(dir));

    const customOut = JSON.parse(
      await bridge.ask("s-custom-cwd", "check", { cwd: customCwd, ephemeral: true })
    ) as { cwd: string; ceiling: string };
    expect(customOut.cwd).toBe(resolve(customCwd));
    expect(customOut.ceiling).not.toContain(resolve(dir));
  });

  it("denies Read/Grep/Glob for runtime state directories in generated settings", () => {
    const dir = makeTempDir();
    new ClaudeBridge({ bin: "non-existent-claude-bin", cwd: dir });
    const settingsFile = readdirSync(join(dir, ".claude")).find(
      (f) => f.startsWith("settings-") && f.endsWith(".json")
    );
    expect(settingsFile).toBeDefined();
    const settings = JSON.parse(readFileSync(join(dir, ".claude", settingsFile!), "utf8")) as {
      permissions: { deny: string[] };
    };
    for (const pattern of [".memory/**", ".schedule/**", ".qq/**", "logs/**"]) {
      expect(settings.permissions.deny).toContain(`Read(${pattern})`);
      expect(settings.permissions.deny).toContain(`Grep(${pattern})`);
      expect(settings.permissions.deny).toContain(`Glob(${pattern})`);
    }
  });

  it("resets legacy initialized sessions without matching cwd instead of passing --resume", async () => {
    const dir = makeTempDir();
    const claudeDir = join(dir, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    const legacyUuid = "11111111-1111-1111-1111-111111111111";
    writeFileSync(
      join(claudeDir, "sessions.json"),
      JSON.stringify({
        "s-legacy": { uuid: legacyUuid, initialized: true },
      }),
      "utf8"
    );

    const fakeBin = await writeFakeClaude(
      dir,
      "fake-legacy-session",
      `process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: JSON.stringify(process.argv.slice(2)) }));\n`
    );
    const bridge = new ClaudeBridge({ bin: fakeBin, cwd: dir, timeoutMs: 10_000 });
    const args = JSON.parse(await bridge.ask("s-legacy", "hello")) as string[];

    expect(args).not.toContain("--resume");
    const sessionIdx = args.indexOf("--session-id");
    expect(sessionIdx).toBeGreaterThanOrEqual(0);
    expect(args[sessionIdx + 1]).not.toBe(legacyUuid);

    const sessions = JSON.parse(readFileSync(join(claudeDir, "sessions.json"), "utf8")) as Record<
      string,
      { uuid: string; initialized: boolean; cwd?: string }
    >;
    expect(sessions["s-legacy"]?.uuid).toBe(args[sessionIdx + 1]!);
    expect(sessions["s-legacy"]?.initialized).toBe(true);
    expect(sessions["s-legacy"]?.cwd).toBe(resolveClaudeSandboxCwd(dir));
  });

  it("includes read-only git fetch commands in default allowed tools without relaxing write denies", async () => {
    const dir = makeTempDir();
    const fakeBin = await writeFakeClaude(
      dir,
      "fake-default-tools",
      `process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: JSON.stringify(process.argv.slice(2)) }));\n`
    );
    const bridge = new ClaudeBridge({ bin: fakeBin, cwd: dir, timeoutMs: 10_000 });
    const args = JSON.parse(await bridge.ask("s-fetch-tools", "hello")) as string[];

    const allowedIdx = args.indexOf("--allowedTools");
    expect(allowedIdx).toBeGreaterThanOrEqual(0);
    const allowed = (args[allowedIdx + 1] ?? "").split(",");
    expect(allowed).toContain("Bash(git fetch:*)");
    expect(allowed).toContain("Bash(git -C * fetch*)");

    const settingsFile = readdirSync(join(dir, ".claude")).find(
      (f) => f.startsWith("settings-") && f.endsWith(".json")
    );
    const settings = JSON.parse(readFileSync(join(dir, ".claude", settingsFile!), "utf8")) as {
      permissions: { deny: string[] };
    };
    expect(settings.permissions.deny).toContain("Edit");
    expect(settings.permissions.deny).toContain("Write");
  });

  it("defaults --max-turns to 60", async () => {
    const dir = makeTempDir();
    const fakeBin = await writeFakeClaude(
      dir,
      "fake-default-max-turns",
      `process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: JSON.stringify(process.argv.slice(2)) }));\n`
    );
    const bridge = new ClaudeBridge({ bin: fakeBin, cwd: dir, timeoutMs: 10_000 });
    const args = JSON.parse(await bridge.ask("s-default-max-turns", "hello")) as string[];

    const maxTurnsIdx = args.indexOf("--max-turns");
    expect(maxTurnsIdx).toBeGreaterThanOrEqual(0);
    expect(args[maxTurnsIdx + 1]).toBe("60");
  });
});
