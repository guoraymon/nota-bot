import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentBridge } from "../agent-bridge";
import type { ScheduledJob, ScheduledRun, TaskExecutionContext } from "../scheduler/types";
import {
  buildCodeReviewPrompt,
  createCodeReviewHandler,
  prepareCodeReviewData,
  validateCodeReviewConfig,
} from "./code-review";

function runGitSync(cwd: string, args: string[]): string {
  const res = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
  }
  return res.stdout.toString().trim();
}

function setupTempGitRepos() {
  const root = mkdtempSync(join(tmpdir(), "nota-bot-cr-"));
  const bareDir = join(root, "origin.git");
  const workDir = join(root, "work");
  const pushDir = join(root, "pusher");

  runGitSync(root, ["init", "--bare", "-b", "main", bareDir]);
  runGitSync(root, ["clone", bareDir, workDir]);
  runGitSync(root, ["clone", bareDir, pushDir]);

  for (const dir of [workDir, pushDir]) {
    runGitSync(dir, ["config", "user.email", "test@example.com"]);
    runGitSync(dir, ["config", "user.name", "Test User"]);
  }

  writeFileSync(join(pushDir, "app.ts"), "export const a = 1;\n", "utf8");
  runGitSync(pushDir, ["add", "."]);
  runGitSync(pushDir, ["commit", "-m", "initial commit"]);
  runGitSync(pushDir, ["push", "-u", "origin", "main"]);
  const initialSha = runGitSync(pushDir, ["rev-parse", "HEAD"]);

  runGitSync(workDir, ["fetch", "origin", "main"]);
  runGitSync(workDir, ["checkout", "main"]);

  // Leave local workDir dirty to prove fetch + review never touches it.
  writeFileSync(join(workDir, "dirty.txt"), "local uncommitted change\n", "utf8");

  return {
    root,
    workDir,
    pushDir,
    initialSha,
    pushCommit: (filename: string, content: string, message: string) => {
      writeFileSync(join(pushDir, filename), content, "utf8");
      runGitSync(pushDir, ["add", filename]);
      runGitSync(pushDir, ["commit", "-m", message]);
      runGitSync(pushDir, ["push", "origin", "main"]);
      return runGitSync(pushDir, ["rev-parse", "HEAD"]);
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function makeContext(stateInit?: unknown): {
  ctx: TaskExecutionContext;
  getSavedState: () => unknown;
} {
  let state = stateInit;
  const job: ScheduledJob = {
    id: "review_backend",
    name: "Backend Review",
    source: "config",
    taskType: "code_review",
    taskConfig: {},
    targets: [{ channel: "dingtalk", isGroup: true, conversationId: "cid_1" }],
    schedule: { type: "cron", expr: "30 9 * * *", timezone: "Asia/Shanghai" },
    timeoutMs: 600_000,
    state: "active",
    consecutiveFailures: 0,
    stateData: stateInit,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const run: ScheduledRun = {
    id: "run_1",
    jobId: job.id,
    trigger: "schedule",
    scheduledAt: Date.now(),
    status: "running",
  };
  return {
    ctx: {
      job,
      run,
      signal: new AbortController().signal,
      getState: <T>() => state as T | undefined,
      setState: <T>(val: T) => {
        state = val;
      },
    },
    getSavedState: () => state,
  };
}

describe("code_review task handler", () => {
  test("validates config and applies defaults", () => {
    const cfg = validateCodeReviewConfig({
      repoName: "backend",
      repoPath: "./demo",
      branch: "main",
    });
    expect(cfg.remote).toBe("origin");
    expect(cfg.rangeMode).toBe("watermark");
    expect(cfg.notifyOnEmpty).toBe(false);
    expect(() => validateCodeReviewConfig({})).toThrow(/repoName/);
  });

  test("fetches without modifying dirty worktree, reviews new commits, excludes lockfiles, and short-circuits empty runs", async () => {
    const repos = setupTempGitRepos();
    try {
      const cfg = validateCodeReviewConfig({
        repoName: "demo-backend",
        repoPath: repos.workDir,
        branch: "main",
        rangeMode: "watermark",
      });

      const sha2 = repos.pushCommit("service.ts", "export const b = 2;\n", "feat: add service");
      repos.pushCommit("package-lock.json", '{"lockfileVersion":3}\n', "chore: update lockfile");
      const headSha = runGitSync(repos.pushDir, ["rev-parse", "HEAD"]);

      const askedPrompts: string[] = [];
      const mockAgent: AgentBridge = {
        async ask(_sessionId, prompt, options) {
          expect(options?.ephemeral).toBe(true);
          askedPrompts.push(prompt);
          return "### 变更概览\n- 新增 `service.ts`\n\n### 风险与问题\n- 未发现明显风险";
        },
      };

      const handler = createCodeReviewHandler({ agent: mockAgent });
      const { ctx, getSavedState } = makeContext({ lastReviewedSha: repos.initialSha });

      const result = await handler.execute(cfg, ctx);
      expect(askedPrompts).toHaveLength(1);
      expect(askedPrompts[0]).toContain("feat: add service");
      expect(askedPrompts[0]).toContain("service.ts");
      expect(askedPrompts[0]).not.toContain('"lockfileVersion"');
      expect(result.output).toContain("未发现明显风险");
      expect(getSavedState()).toMatchObject({ lastReviewedSha: headSha });
      expect(sha2).toBeTruthy();

      // Verify dirty file in workDir was untouched.
      expect(await Bun.file(join(repos.workDir, "dirty.txt")).text()).toBe("local uncommitted change\n");

      // Second run with no new commits short-circuits without calling agent.
      const { ctx: ctx2 } = makeContext(getSavedState());
      const emptyResult = await handler.execute(cfg, ctx2);
      expect(emptyResult.silent).toBe(true);
      expect(askedPrompts).toHaveLength(1);
    } finally {
      repos.cleanup();
    }
  });

  test("truncates oversized diff cleanly", async () => {
    const repos = setupTempGitRepos();
    try {
      const cfg = validateCodeReviewConfig({
        repoName: "demo",
        repoPath: repos.workDir,
        branch: "main",
        maxDiffBytes: 120,
      });
      repos.pushCommit(
        "big.ts",
        Array.from({ length: 40 }, (_, i) => `export const line${i} = ${i};`).join("\n") + "\n",
        "feat: big file"
      );
      const data = await prepareCodeReviewData(cfg, {
        timeZone: "Asia/Shanghai",
        lastReviewedSha: repos.initialSha,
      });
      expect("empty" in data).toBe(false);
      if (!("empty" in data)) {
        expect(data.diffTruncated).toBe(true);
        const prompt = buildCodeReviewPrompt(cfg, data);
        expect(prompt).toContain("已截断");
      }
    } finally {
      repos.cleanup();
    }
  });
});
