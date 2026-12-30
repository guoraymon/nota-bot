import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutboundDeliveryRegistry } from "../delivery";
import { AT_GRACE_MS, MINUTE_MS } from "./rules";
import { Scheduler } from "./scheduler";
import { ScheduleStore } from "./store";
import type { ScheduledJob, TaskHandler } from "./types";
import { CnWorkdayCalendar } from "./workday-calendar";

const SILENT_LOGGER = {
  log: () => {},
  warn: () => {},
  error: () => {},
};

function createTestEnv(initialNow: number) {
  let now = initialNow;
  const store = new ScheduleStore({ dbPath: ":memory:" });
  const delivery = new OutboundDeliveryRegistry();
  const sent: string[] = [];

  delivery.register("dingtalk", "default", {
    async send(_target, content) {
      sent.push(content);
    },
  });

  const scheduler = new Scheduler({
    store,
    delivery,
    clock: () => now,
    logger: SILENT_LOGGER,
  });

  return {
    store,
    delivery,
    scheduler,
    sent,
    setNow: (ts: number) => {
      now = ts;
    },
    getNow: () => now,
  };
}

function makeJob(overrides: Partial<ScheduledJob> = {}): ScheduledJob {
  const base = Date.parse("2026-12-29T00:00:00Z");
  return {
    id: "job_1",
    name: "Daily Demo",
    source: "config",
    taskType: "demo",
    taskConfig: { msg: "hi" },
    targets: [{ channel: "dingtalk", isGroup: true, conversationId: "cid_1" }],
    schedule: { type: "cron", expr: "30 9 * * *", timezone: "Asia/Shanghai" },
    timeoutMs: 10_000,
    state: "active",
    nextRunAt: Date.parse("2026-12-29T01:30:00Z"),
    consecutiveFailures: 0,
    createdAt: base,
    updatedAt: base,
    ...overrides,
  };
}

async function waitForIdle(store: ScheduleStore, jobId: string): Promise<void> {
  for (let i = 0; i < 50; i++) {
    if (!store.hasRunningRun(jobId)) return;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for job ${jobId} to finish`);
}

describe("Scheduler", () => {
  test("executes due job, persists stateData, and advances nextRunAt", async () => {
    const dueAt = Date.parse("2026-12-29T01:30:00Z");
    const env = createTestEnv(dueAt);
    try {
      const handler: TaskHandler<{ msg: string }> = {
        type: "demo",
        validateConfig: (c) => c as { msg: string },
        async execute(cfg, ctx) {
          const prev = ctx.getState<{ count: number }>()?.count ?? 0;
          ctx.setState({ count: prev + 1 });
          return { output: `${cfg.msg} #${prev + 1}` };
        },
      };
      env.scheduler.registerHandler(handler);
      env.store.saveJob(makeJob());

      await env.scheduler.tick();
      await waitForIdle(env.store, "job_1");

      expect(env.sent).toEqual(["hi #1"]);
      const job = env.store.getJob("job_1")!;
      expect(job.lastStatus).toBe("succeeded");
      expect(job.stateData).toEqual({ count: 1 });
      expect(job.nextRunAt).toBe(Date.parse("2026-12-30T01:30:00Z"));
    } finally {
      await env.scheduler.stop();
      env.store.close();
    }
  });

  test("does not deliver when handler returns silent", async () => {
    const env = createTestEnv(Date.parse("2026-12-29T01:30:00Z"));
    try {
      env.scheduler.registerHandler({
        type: "demo",
        validateConfig: (c) => c,
        async execute() {
          return { silent: true };
        },
      });
      env.store.saveJob(makeJob());

      const run = await env.scheduler.runNow("job_1");
      expect(run.status).toBe("silent");
      expect(env.sent).toEqual([]);
    } finally {
      await env.scheduler.stop();
      env.store.close();
    }
  });

  test("stores summary in run.output on silent run without overwriting job.lastResultSummary", async () => {
    const env = createTestEnv(Date.parse("2026-12-29T01:30:00Z"));
    try {
      env.scheduler.registerHandler({
        type: "demo",
        validateConfig: (c) => c,
        async execute() {
          return { silent: true, summary: "已审查 3 个提交，未发现严重问题" };
        },
      });
      env.store.saveJob(makeJob({ lastResultSummary: "previous delivered summary" }));

      const run = await env.scheduler.runNow("job_1");
      expect(run.status).toBe("silent");
      expect(run.output).toBe("已审查 3 个提交，未发现严重问题");
      expect(env.sent).toEqual([]);

      const jobAfter = env.store.getJob("job_1")!;
      expect(jobAfter.lastResultSummary).toBe("previous delivered summary");
    } finally {
      await env.scheduler.stop();
      env.store.close();
    }
  });

  test("skips overlapping run", async () => {
    const env = createTestEnv(Date.parse("2026-12-29T01:30:00Z"));
    try {
      env.store.saveJob(makeJob());
      env.store.saveRun({
        id: "run_active",
        jobId: "job_1",
        trigger: "schedule",
        scheduledAt: Date.parse("2026-12-29T01:30:00Z"),
        status: "running",
      });

      const run = await env.scheduler.runNow("job_1");
      expect(run.status).toBe("skipped");
      expect(run.skipReason).toBe("overlap");
    } finally {
      await env.scheduler.stop();
      env.store.close();
    }
  });

  test("disables job after 3 consecutive failures and sends notice", async () => {
    const env = createTestEnv(Date.parse("2026-12-29T01:30:00Z"));
    try {
      env.scheduler.registerHandler({
        type: "demo",
        validateConfig: (c) => c,
        async execute() {
          throw new Error("boom");
        },
      });
      env.store.saveJob(makeJob());

      await env.scheduler.runNow("job_1");
      await env.scheduler.runNow("job_1");
      await env.scheduler.runNow("job_1");

      const job = env.store.getJob("job_1")!;
      expect(job.state).toBe("disabled");
      expect(job.disabledReason).toBe("failures");
      expect(job.consecutiveFailures).toBe(3);
      expect(job.nextRunAt).toBeUndefined();
      expect(env.sent).toHaveLength(3);
      expect(env.sent[2]).toContain("已自动停用");
    } finally {
      await env.scheduler.stop();
      env.store.close();
    }
  });

  test("archives one-shot job on success and disables when expired past grace", async () => {
    const at = Date.parse("2026-12-29T02:00:00Z");
    const env = createTestEnv(at);
    try {
      env.scheduler.registerHandler({
        type: "demo",
        validateConfig: (c) => c,
        async execute() {
          return { output: "reminder" };
        },
      });
      env.store.saveJob(
        makeJob({
          id: "once_ok",
          schedule: { type: "at", at: "2026-12-29T02:00:00Z" },
          nextRunAt: at,
        })
      );
      env.store.saveJob(
        makeJob({
          id: "once_missed",
          schedule: { type: "at", at: "2026-12-29T02:00:00Z" },
          nextRunAt: at - AT_GRACE_MS - MINUTE_MS,
        })
      );

      await env.scheduler.tick();
      await waitForIdle(env.store, "once_ok");

      expect(env.store.getJob("once_ok")?.state).toBe("archived");
      expect(env.store.getJob("once_missed")?.state).toBe("disabled");
      expect(env.store.getJob("once_missed")?.disabledReason).toBe("missed_one_shot");
    } finally {
      await env.scheduler.stop();
      env.store.close();
    }
  });

  test("recovers interrupted running jobs on start", async () => {
    const env = createTestEnv(Date.parse("2026-12-29T05:00:00Z"));
    try {
      env.store.saveJob(makeJob({ nextRunAt: Date.parse("2026-12-30T01:30:00Z") }));
      env.store.saveRun({
        id: "run_stale",
        jobId: "job_1",
        trigger: "schedule",
        scheduledAt: Date.parse("2026-12-29T01:30:00Z"),
        status: "running",
      });

      env.scheduler.start();
      await Bun.sleep(20);

      expect(env.store.getRun("run_stale")?.status).toBe("failed");
      expect(env.store.getRun("run_stale")?.error).toContain("interrupted");
      expect(env.store.getJob("job_1")?.consecutiveFailures).toBe(1);
    } finally {
      await env.scheduler.stop();
      env.store.close();
    }
  });

  test("marks recurring run failed when all delivery targets fail and disables after 3 failures", async () => {
    const env = createTestEnv(Date.parse("2026-12-29T01:30:00Z"));
    try {
      env.delivery.register("dingtalk", "fail", {
        async send() {
          throw new Error("QPS limit exceeded");
        },
      });
      env.scheduler.registerHandler({
        type: "demo",
        validateConfig: (c) => c,
        async execute() {
          return { output: "important reminder" };
        },
      });
      env.store.saveJob(
        makeJob({
          lastResultSummary: "previous summary",
          targets: [{ channel: "dingtalk", channelKey: "fail", isGroup: false, userId: "u1" }],
        })
      );

      const run1 = await env.scheduler.runNow("job_1");
      expect(run1.status).toBe("failed");
      expect(run1.output).toBe("important reminder");
      expect(run1.error).toContain("消息投递全部失败");
      expect(run1.error).toContain("QPS limit exceeded");

      const after1 = env.store.getJob("job_1")!;
      expect(after1.state).toBe("active");
      expect(after1.lastStatus).toBe("failed");
      expect(after1.consecutiveFailures).toBe(1);
      expect(after1.lastResultSummary).toBe("previous summary");

      await env.scheduler.runNow("job_1");
      await env.scheduler.runNow("job_1");

      const after3 = env.store.getJob("job_1")!;
      expect(after3.state).toBe("disabled");
      expect(after3.disabledReason).toBe("failures");
      expect(after3.consecutiveFailures).toBe(3);
      expect(after3.nextRunAt).toBeUndefined();
      expect(after3.lastResultSummary).toBe("previous summary");
      expect(env.sent).toEqual([]);
    } finally {
      await env.scheduler.stop();
      env.store.close();
    }
  });

  test("disables scheduled one-shot job instead of archiving when all deliveries fail", async () => {
    const at = Date.parse("2026-12-29T02:00:00Z");
    const env = createTestEnv(at);
    try {
      env.delivery.register("dingtalk", "fail", {
        async send() {
          throw new Error("403 QpsLimitForApi");
        },
      });
      env.scheduler.registerHandler({
        type: "demo",
        validateConfig: (c) => c,
        async execute() {
          return { output: "one-shot reminder" };
        },
      });
      env.store.saveJob(
        makeJob({
          id: "once_fail",
          schedule: { type: "at", at: "2026-12-29T02:00:00Z" },
          nextRunAt: at,
          targets: [{ channel: "dingtalk", channelKey: "fail", isGroup: false, userId: "u1" }],
        })
      );

      await env.scheduler.tick();
      await waitForIdle(env.store, "once_fail");

      const job = env.store.getJob("once_fail")!;
      expect(job.state).toBe("disabled");
      expect(job.disabledReason).toBe("failures");
      expect(job.lastStatus).toBe("failed");
      expect(job.nextRunAt).toBeUndefined();

      const runs = env.store.listRuns("once_fail");
      expect(runs[0]?.status).toBe("failed");
      expect(runs[0]?.output).toBe("one-shot reminder");
      expect(runs[0]?.error).toContain("消息投递全部失败");
    } finally {
      await env.scheduler.stop();
      env.store.close();
    }
  });

  test("records partial delivery error while keeping run succeeded", async () => {
    const env = createTestEnv(Date.parse("2026-12-29T01:30:00Z"));
    try {
      env.delivery.register("dingtalk", "ok", {
        async send(_target, content) {
          env.sent.push(content);
        },
      });
      env.delivery.register("dingtalk", "fail", {
        async send() {
          throw new Error("target down");
        },
      });
      env.scheduler.registerHandler({
        type: "demo",
        validateConfig: (c) => c,
        async execute() {
          return { output: "broadcast" };
        },
      });
      env.store.saveJob(
        makeJob({
          consecutiveFailures: 2,
          targets: [
            { channel: "dingtalk", channelKey: "ok", isGroup: true, conversationId: "cid_ok" },
            { channel: "dingtalk", channelKey: "fail", isGroup: false, userId: "u_fail" },
          ],
        })
      );

      const run = await env.scheduler.runNow("job_1");
      expect(run.status).toBe("succeeded");
      expect(run.error).toContain("消息部分投递失败 (1/2)");
      expect(run.error).toContain("target down");
      expect(env.sent).toEqual(["broadcast"]);

      const job = env.store.getJob("job_1")!;
      expect(job.lastStatus).toBe("succeeded");
      expect(job.consecutiveFailures).toBe(0);
    } finally {
      await env.scheduler.stop();
      env.store.close();
    }
  });

  test("recomputes workdaysOnly jobs when CnWorkdayCalendar loads holiday/makeup data", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nota-bot-sched-wd-"));
    const store = new ScheduleStore({ dbPath: ":memory:" });
    const delivery = new OutboundDeliveryRegistry();
    delivery.register("dingtalk", "main", { async send() {} });

    // 2025-12-31 10:00 CST (02:00Z) Wed
    const now = Date.parse("2025-12-31T02:00:00Z");
    const calendar = new CnWorkdayCalendar({
      cacheDir: dir,
      clock: () => now,
      logger: { log: () => {}, warn: () => {} },
      fetchFn: async (url) => {
        if (url.includes("2026.json")) {
          return new Response(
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
          );
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    const scheduler = new Scheduler({
      store,
      delivery,
      workdayCalendar: calendar,
      clock: () => now,
      logger: SILENT_LOGGER,
    });

    try {
      // Initially without 2026 data, nextRunAt falls back to Thu 2026-01-01.
      store.saveJob(
        makeJob({
          id: "wd_job",
          schedule: {
            type: "cron",
            expr: "30 9 * * *",
            timezone: "Asia/Shanghai",
            workdaysOnly: true,
          },
          nextRunAt: Date.parse("2026-01-01T01:30:00Z"),
        })
      );

      expect(await calendar.ensureYear(2026)).toBe(true);
      expect(scheduler.recomputeWorkdayJobs()).toBe(1);

      // After loading 2026 holiday data, skips Jan 1-3 and lands on makeup Sunday Jan 4.
      expect(store.getJob("wd_job")?.nextRunAt).toBe(Date.parse("2026-01-04T01:30:00Z"));
    } finally {
      await scheduler.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
