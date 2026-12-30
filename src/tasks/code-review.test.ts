import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentBridge } from "../agent-bridge";
import type { ScheduledJob, ScheduledRun, TaskExecutionContext } from "../scheduler/types";
import { CnWorkdayCalendar } from "../scheduler/workday-calendar";
import {
  buildCodeReviewPrompt,
  createCodeReviewHandler,
  createCodeReviewTool,
  getWorkdayLookbackWindow,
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
      const fullPath = join(pushDir, filename);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content, "utf8");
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
      let capturedWorktree: string | undefined;
      let capturedTools: readonly string[] | undefined;
      let worktreeHadNewFile = false;
      let mockReply = "### 严重缺陷\n- **位置**：`abc1234` · `service.ts`";
      const mockAgent: AgentBridge = {
        async ask(_sessionId, prompt, options) {
          expect(options?.ephemeral).toBe(true);
          capturedWorktree = options?.cwd;
          capturedTools = options?.allowedTools;
          if (capturedWorktree) {
            worktreeHadNewFile = existsSync(join(capturedWorktree, "service.ts"));
          }
          askedPrompts.push(prompt);
          return mockReply;
        },
      };

      const worktreeRoot = join(repos.root, "worktrees");
      const handler = createCodeReviewHandler({ agent: mockAgent, worktreeRoot });
      const { ctx, getSavedState } = makeContext({ lastReviewedSha: repos.initialSha });

      const result = await handler.execute(cfg, ctx);
      expect(askedPrompts).toHaveLength(1);
      expect(askedPrompts[0]).toContain("feat: add service");
      expect(askedPrompts[0]).toContain("service.ts");
      expect(askedPrompts[0]).toContain("NO_CRITICAL_ISSUES");
      expect(askedPrompts[0]).not.toContain('"lockfileVersion"');
      expect(capturedTools).toEqual(["Read", "Grep", "Glob"]);
      expect(capturedWorktree).toBeTruthy();
      expect(capturedWorktree).not.toBe(repos.workDir);
      expect(worktreeHadNewFile).toBe(true);
      expect(existsSync(capturedWorktree!)).toBe(true);
      expect(result.silent).toBeUndefined();
      expect(result.output).toContain("严重缺陷");
      expect(getSavedState()).toMatchObject({ lastReviewedSha: headSha });
      expect(sha2).toBeTruthy();

      // Verify dirty file in workDir was untouched and stale workDir still does not have service.ts.
      expect(await Bun.file(join(repos.workDir, "dirty.txt")).text()).toBe("local uncommitted change\n");
      expect(existsSync(join(repos.workDir, "service.ts"))).toBe(false);

      // Second run with no new commits short-circuits without calling agent.
      const { ctx: ctx2 } = makeContext(getSavedState());
      const emptyResult = await handler.execute(cfg, ctx2);
      expect(emptyResult.silent).toBe(true);
      expect(emptyResult.summary).toContain("无新增提交");
      expect(askedPrompts).toHaveLength(1);

      // Third run reuses the same persistent worktree and checks out the new commit.
      const firstWorktree = capturedWorktree;
      const sha3 = repos.pushCommit("ok.ts", "export const ok = true;\n", "feat: safe change");
      mockReply = "`NO_CRITICAL_ISSUES`";
      const { ctx: ctx3, getSavedState: getSavedState3 } = makeContext(getSavedState());
      const cleanResult = await handler.execute(cfg, ctx3);
      expect(capturedWorktree).toBe(firstWorktree);
      expect(existsSync(join(firstWorktree!, "ok.ts"))).toBe(true);
      expect(cleanResult.silent).toBeUndefined();
      expect(cleanResult.output).toContain("审查完成，未发现严重问题");
      expect(cleanResult.output).not.toContain("个提交");
      expect(cleanResult.summary).toContain("未发现严重问题");
      expect(cleanResult.summary).not.toContain("个提交");
      expect(getSavedState3()).toMatchObject({ lastReviewedSha: sha3 });
    } finally {
      repos.cleanup();
    }
  }, 15_000);

  test("supports manual range and date overrides without advancing watermark", async () => {
    const repos = setupTempGitRepos();
    try {
      const cfg = validateCodeReviewConfig({
        repoName: "demo-backend",
        repoPath: repos.workDir,
        branch: "main",
        rangeMode: "watermark",
      });
      repos.pushCommit("a.ts", "export const a1 = 1;\n", "feat: a");
      const sha2 = repos.pushCommit("b.ts", "export const b1 = 2;\n", "feat: b");

      const mockAgent: AgentBridge = {
        async ask() {
          return "### 严重缺陷\n- **位置**：`b.ts`";
        },
      };

      const worktreeRoot = join(repos.root, "worktrees");
      let preparedSeen = 0;
      const rerunHandler = createCodeReviewHandler({
        agent: mockAgent,
        worktreeRoot,
        range: `${repos.initialSha}..${sha2}`,
        onPrepared: (data) => {
          preparedSeen = data.commits.length;
        },
      });
      const { ctx: ctx1, getSavedState: getSavedState1 } = makeContext({ lastReviewedSha: sha2 });
      const rerunResult = await rerunHandler.execute(cfg, ctx1);
      expect(preparedSeen).toBe(2);
      expect(rerunResult.output).toContain("严重缺陷");
      expect(getSavedState1()).toEqual({ lastReviewedSha: sha2 });

      const todayStr = new Date().toISOString().slice(0, 10);
      const dateHandler = createCodeReviewHandler({
        agent: mockAgent,
        worktreeRoot,
        date: todayStr,
      });
      const { ctx: ctx2, getSavedState: getSavedState2 } = makeContext({ lastReviewedSha: sha2 });
      const dateResult = await dateHandler.execute(cfg, ctx2);
      expect(dateResult.output).toContain("严重缺陷");
      expect(getSavedState2()).toEqual({ lastReviewedSha: sha2 });
    } finally {
      repos.cleanup();
    }
  }, 15_000);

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

  test("excludes nested glob patterns and short-circuits when all commits are excluded", async () => {
    const repos = setupTempGitRepos();
    try {
      const cfg = validateCodeReviewConfig({
        repoName: "demo",
        repoPath: repos.workDir,
        branch: "main",
        excludePatterns: ["config/game_*/**", "lang/**"],
      });
      expect(cfg.excludePatterns).toContain("package-lock.json");
      expect(cfg.excludePatterns).toContain("config/game_*/**");

      repos.pushCommit("config/game_dt/item.php", "<?php return [];\n", "chore: parse dt config");
      const headSha = repos.pushCommit("lang/dt/language.php", "<?php define('A', 'B');\n", "chore: parse lang");

      let called = false;
      const mockAgent: AgentBridge = {
        async ask() {
          called = true;
          return "should not run";
        },
      };

      const handler = createCodeReviewHandler({ agent: mockAgent });
      const { ctx, getSavedState } = makeContext({ lastReviewedSha: repos.initialSha });
      const result = await handler.execute(cfg, ctx);

      expect(called).toBe(false);
      expect(result.silent).toBe(true);
      expect(result.summary).toContain("已排除文件");
      expect(result.summary).not.toContain("个提交");
      expect(getSavedState()).toMatchObject({ lastReviewedSha: headSha });
    } finally {
      repos.cleanup();
    }
  }, 15_000);

  test("run_code_review tool validates input, hides local paths, and pushes results asynchronously", async () => {
    const repos = setupTempGitRepos();
    try {
      const cfg = validateCodeReviewConfig({
        repoName: "demo-backend",
        repoPath: repos.workDir,
        branch: "main",
      });
      const sha2 = repos.pushCommit("risk.ts", "export const x = 1;\n", "feat: risky change");

      let mockReply = "### 严重缺陷\n- **位置**：`risk.ts`";
      const mockAgent: AgentBridge = {
        async ask() {
          return mockReply;
        },
      };

      const tool = createCodeReviewTool({
        agent: mockAgent,
        targets: [{ id: "daily-demo", name: "Demo Review", config: cfg, timeZone: "Asia/Shanghai" }],
        worktreeRoot: join(repos.root, "worktrees"),
      });

      // Tool description must not leak absolute repo paths.
      expect(tool.description).toContain("demo-backend");
      expect(tool.description).not.toContain(repos.workDir);

      const messages: string[] = [];
      const turnCtx = {
        turnId: "t1",
        scope: "chat" as const,
        sessionId: "dingtalk-group-1",
        onProgress: async (text: string) => {
          messages.push(text);
        },
      };

      // Invalid repo / date fail synchronously.
      expect(await tool.handler({ repo: "unknown" }, turnCtx)).toContain("未找到");
      expect(await tool.handler({ date: "bad-date" }, turnCtx)).toContain("参数错误");

      // Valid invocation returns immediately and pushes finding via onProgress.
      const ack = await tool.handler({ repo: "demo-backend", range: `${repos.initialSha}..${sha2}` }, turnCtx);
      expect(ack).toContain("已受理");
      for (let i = 0; i < 100 && messages.length === 0; i++) {
        await Bun.sleep(30);
      }
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("严重缺陷");

      // Clean review notifies user explicitly instead of staying silent on manual request.
      mockReply = "NO_CRITICAL_ISSUES";
      await tool.handler({ repo: "daily-demo", range: `${repos.initialSha}..${sha2}` }, turnCtx);
      for (let i = 0; i < 100 && messages.length < 2; i++) {
        await Bun.sleep(30);
      }
      expect(messages).toHaveLength(2);
      expect(messages[1]).toContain("未发现严重问题");
    } finally {
      repos.cleanup();
    }
  }, 15_000);

  test("getWorkdayLookbackWindow spans previous statutory workday through yesterday", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nota-bot-cr-wd-"));
    try {
      const calendar = new CnWorkdayCalendar({
        cacheDir: dir,
        logger: { log: () => {}, warn: () => {} },
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              year: 2026,
              days: [
                { name: "元旦", date: "2026-01-01", isOffDay: true },
                { name: "元旦", date: "2026-01-02", isOffDay: true },
                { name: "元旦", date: "2026-01-03", isOffDay: true },
                { name: "元旦", date: "2026-01-04", isOffDay: false },
              ],
            }),
            { status: 200 }
          ),
      });
      await calendar.ensureYear(2026);

      // Normal weekday: Tue 2026-12-29 -> single day 2026-12-28
      const tue = getWorkdayLookbackWindow(
        Date.parse("2026-12-29T09:30:00+08:00"),
        "Asia/Shanghai",
        calendar
      );
      expect(tue.label).toBe("2026-12-28");

      // Monday after weekend: Mon 2026-12-28 -> 2026-12-25..2026-12-27
      const mon = getWorkdayLookbackWindow(
        Date.parse("2026-12-28T09:30:00+08:00"),
        "Asia/Shanghai",
        calendar
      );
      expect(mon.label).toBe("2026-12-25..2026-12-27");

      // Makeup Sunday 2026-01-04 after Jan 1-3 holiday -> 2025-12-31..2026-01-03
      const makeupSun = getWorkdayLookbackWindow(
        Date.parse("2026-01-04T09:30:00+08:00"),
        "Asia/Shanghai",
        calendar
      );
      expect(makeupSun.label).toBe("2025-12-31..2026-01-03");

      // Monday 2026-01-05 after makeup Sunday -> single day 2026-01-04
      const monAfterMakeup = getWorkdayLookbackWindow(
        Date.parse("2026-01-05T09:30:00+08:00"),
        "Asia/Shanghai",
        calendar
      );
      expect(monAfterMakeup.label).toBe("2026-01-04");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rangeMode yesterday with workdaysOnly captures Friday commits on Monday morning", async () => {
    const repos = setupTempGitRepos();
    try {
      const cfg = validateCodeReviewConfig({
        repoName: "demo-backend",
        repoPath: repos.workDir,
        branch: "main",
        rangeMode: "yesterday",
      });

      // Create a commit dated Friday 2026-12-25 15:00 +08:00
      writeFileSync(join(repos.pushDir, "fri.ts"), "export const fri = 1;\n", "utf8");
      const addRes = Bun.spawnSync(["git", "add", "fri.ts"], { cwd: repos.pushDir });
      if (addRes.exitCode !== 0) throw new Error("git add failed");
      const commitRes = Bun.spawnSync(["git", "commit", "-m", "feat: friday work"], {
        cwd: repos.pushDir,
        env: {
          ...process.env,
          GIT_AUTHOR_DATE: "2026-12-25T15:00:00+08:00",
          GIT_COMMITTER_DATE: "2026-12-25T15:00:00+08:00",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      if (commitRes.exitCode !== 0) throw new Error(commitRes.stderr.toString());
      runGitSync(repos.pushDir, ["push", "origin", "main"]);

      const mondayMorning = Date.parse("2026-12-28T09:30:00+08:00");
      const mockAgent: AgentBridge = {
        async ask() {
          return "NO_CRITICAL_ISSUES";
        },
      };
      const handler = createCodeReviewHandler({
        agent: mockAgent,
        clock: () => mondayMorning,
        worktreeRoot: join(repos.root, "worktrees"),
      });

      // Without workdaysOnly -> only checks Sunday 2026-12-27 -> empty/silent.
      const regularCtx = makeContext().ctx;
      const regularRes = await handler.execute(cfg, regularCtx);
      expect(regularRes.silent).toBe(true);
      expect(regularRes.summary).toContain("无新增提交");

      // With workdaysOnly -> spans 2026-12-25..2026-12-27 -> catches Friday commit.
      const workdayCtx: TaskExecutionContext = {
        ...regularCtx,
        job: {
          ...regularCtx.job,
          schedule: {
            type: "cron",
            expr: "30 9 * * *",
            timezone: "Asia/Shanghai",
            workdaysOnly: true,
          },
        },
      };
      const workdayRes = await handler.execute(cfg, workdayCtx);
      expect(workdayRes.silent).toBeUndefined();
      expect(workdayRes.output).toContain("2026-12-25..2026-12-27");
      expect(workdayRes.output).toContain("审查完成，未发现严重问题");
    } finally {
      repos.cleanup();
    }
  }, 15_000);
});
