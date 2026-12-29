import { describe, expect, test } from "bun:test";
import { RUN_HISTORY_LIMIT } from "./rules";
import { ScheduleStore } from "./store";
import type { ScheduledJob } from "./types";

function makeJob(overrides: Partial<ScheduledJob> = {}): ScheduledJob {
  const now = Date.parse("2026-12-29T00:00:00Z");
  return {
    id: "job_1",
    name: "Test Job",
    source: "chat",
    taskType: "prompt",
    taskConfig: { prompt: "hello" },
    sessionId: "dingtalk-group-demo",
    creatorUserId: "u1",
    targets: [{ channel: "dingtalk", isGroup: true, conversationId: "cid_demo" }],
    schedule: { type: "cron", expr: "30 9 * * *", timezone: "Asia/Shanghai" },
    timeoutMs: 600_000,
    state: "active",
    nextRunAt: Date.parse("2026-12-29T01:30:00Z"),
    consecutiveFailures: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("ScheduleStore", () => {
  test("saves, queries, lists due jobs, and cascades deletes", () => {
    const store = new ScheduleStore({ dbPath: ":memory:" });
    try {
      const job = makeJob();
      store.saveJob(job);
      expect(store.getJob("job_1")?.name).toBe("Test Job");
      expect(store.getNextActiveRunAt()).toBe(Date.parse("2026-12-29T01:30:00Z"));
      expect(store.listDueJobs(Date.parse("2026-12-29T01:29:59Z"))).toHaveLength(0);
      expect(store.listDueJobs(Date.parse("2026-12-29T01:30:00Z"))).toHaveLength(1);

      store.saveRun({
        id: "run_1",
        jobId: "job_1",
        trigger: "schedule",
        scheduledAt: Date.parse("2026-12-29T01:30:00Z"),
        status: "running",
      });
      expect(store.hasRunningRun("job_1")).toBe(true);
      expect(store.listRunningRuns()).toHaveLength(1);

      expect(store.deleteJob("job_1")).toBe(true);
      expect(store.getJob("job_1")).toBeUndefined();
      expect(store.listRuns("job_1")).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  test("trims run history to RUN_HISTORY_LIMIT per job", () => {
    const store = new ScheduleStore({ dbPath: ":memory:" });
    try {
      store.saveJob(makeJob());
      const total = RUN_HISTORY_LIMIT + 15;
      for (let i = 0; i < total; i++) {
        store.saveRun({
          id: `run_${i}`,
          jobId: "job_1",
          trigger: "schedule",
          scheduledAt: 1_000_000 + i * 1_000,
          status: "succeeded",
        });
      }
      const runs = store.listRuns("job_1", total + 10);
      expect(runs).toHaveLength(RUN_HISTORY_LIMIT);
      expect(runs[0]?.id).toBe(`run_${total - 1}`);
    } finally {
      store.close();
    }
  });

  test("syncConfigJobs preserves runtime stateData, manual pause, and leaves chat jobs alone", () => {
    const store = new ScheduleStore({ dbPath: ":memory:" });
    try {
      const t0 = Date.parse("2026-12-29T00:00:00Z");
      store.saveJob(makeJob({ id: "chat_1", source: "chat" }));

      store.syncConfigJobs(
        [
          {
            id: "review_backend",
            name: "Backend Review",
            type: "code_review",
            schedule: { type: "cron", expr: "30 9 * * *", timezone: "Asia/Shanghai" },
            targets: [{ channel: "dingtalk", isGroup: true, conversationId: "cid_1" }],
            config: { repoPath: "/repo" },
          },
          {
            id: "stale_job",
            name: "Stale",
            type: "code_review",
            schedule: { type: "cron", expr: "0 10 * * *", timezone: "Asia/Shanghai" },
            targets: [],
            config: {},
          },
        ],
        t0
      );

      store.updateJobStateData("review_backend", { lastReviewedSha: "abc123" }, t0 + 10);
      const created = store.getJob("review_backend")!;
      store.saveJob({ ...created, state: "paused", nextRunAt: undefined });

      // Re-sync without stale_job and with updated name/schedule
      store.syncConfigJobs(
        [
          {
            id: "review_backend",
            name: "Backend Daily Review",
            enabled: true,
            type: "code_review",
            schedule: { type: "cron", expr: "0 9 * * *", timezone: "Asia/Shanghai" },
            targets: [{ channel: "dingtalk", isGroup: true, conversationId: "cid_1" }],
            config: { repoPath: "/repo" },
          },
        ],
        t0 + 20
      );

      const updated = store.getJob("review_backend")!;
      expect(updated.name).toBe("Backend Daily Review");
      expect(updated.state).toBe("paused");
      expect(updated.stateData).toEqual({ lastReviewedSha: "abc123" });
      expect(store.getJob("stale_job")).toBeUndefined();
      expect(store.getJob("chat_1")).toBeDefined();
    } finally {
      store.close();
    }
  });
});
