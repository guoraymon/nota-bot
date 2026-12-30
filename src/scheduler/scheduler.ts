import { randomBytes } from "node:crypto";
import type { OutboundDeliveryRegistry } from "../delivery";
import { MAX_CONSECUTIVE_FAILURES, nextRunAt, resolveDue, type WorkdayChecker } from "./rules";
import type { ScheduleStore } from "./store";
import type {
  ScheduledJob,
  ScheduledRun,
  ScheduledRunTrigger,
  TaskExecutionContext,
  TaskHandler,
} from "./types";
import type { CnWorkdayCalendar } from "./workday-calendar";

const MAX_SUMMARY_CHARS = 1500;
const MAX_OUTPUT_CHARS = 8000;
const MAX_ERROR_CHARS = 1000;

export interface SchedulerLogger {
  log(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export interface SchedulerOptions {
  store: ScheduleStore;
  delivery: OutboundDeliveryRegistry;
  workdayCalendar?: CnWorkdayCalendar;
  clock?: () => number;
  maxPollIntervalMs?: number;
  logger?: SchedulerLogger;
}

function generateRunId(): string {
  return `run_${randomBytes(5).toString("hex")}`;
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n...(已截断)`;
}

export class Scheduler {
  private readonly store: ScheduleStore;
  private readonly delivery: OutboundDeliveryRegistry;
  private readonly workdayCalendar?: CnWorkdayCalendar;
  private readonly isWorkday?: WorkdayChecker;
  private readonly clock: () => number;
  private readonly maxPollIntervalMs: number;
  private readonly logger: SchedulerLogger;
  private readonly handlers = new Map<string, TaskHandler<unknown>>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly activePromises = new Set<Promise<void>>();
  private timer?: ReturnType<typeof setTimeout>;
  private started = false;

  constructor(options: SchedulerOptions) {
    this.store = options.store;
    this.delivery = options.delivery;
    this.workdayCalendar = options.workdayCalendar;
    this.isWorkday = options.workdayCalendar
      ? (ts, tz) => options.workdayCalendar!.isWorkdayAt(ts, tz)
      : undefined;
    this.clock = options.clock ?? (() => Date.now());
    this.maxPollIntervalMs = options.maxPollIntervalMs ?? 60_000;
    this.logger = options.logger ?? console;
  }

  registerHandler<TConfig>(handler: TaskHandler<TConfig>): void {
    this.handlers.set(handler.type, handler as TaskHandler<unknown>);
  }

  getHandler(type: string): TaskHandler<unknown> | undefined {
    return this.handlers.get(type);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.recoverInterruptedRuns();
    this.warmWorkdayCalendar();
    void this.tick();
  }

  /** Recompute `nextRunAt` for all active `workdaysOnly` cron jobs after calendar updates. */
  recomputeWorkdayJobs(): number {
    const now = this.clock();
    const activeJobs = this.store.listJobs({ state: "active" });
    let updatedCount = 0;

    for (const job of activeJobs) {
      if (job.schedule.type !== "cron" || !job.schedule.workdaysOnly) continue;
      const next = nextRunAt(job.schedule, now, this.isWorkday);
      if (next !== job.nextRunAt) {
        this.store.saveJob({
          ...job,
          nextRunAt: next,
          updatedAt: now,
        });
        updatedCount += 1;
      }
    }

    if (updatedCount > 0) {
      this.reschedule();
    }
    return updatedCount;
  }

  private warmWorkdayCalendar(): void {
    if (!this.workdayCalendar) return;
    const year = new Date(this.clock()).getUTCFullYear();
    void this.workdayCalendar
      .ensureYears([year, year + 1])
      .then((updated) => {
        if (updated) {
          this.recomputeWorkdayJobs();
        }
      })
      .catch((err) => {
        this.logger.warn("[Scheduler] workday calendar refresh failed:", err);
      });
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    for (const controller of this.activeControllers.values()) {
      controller.abort();
    }
    if (this.activePromises.size > 0) {
      await Promise.allSettled(Array.from(this.activePromises));
    }
  }

  reschedule(): void {
    if (!this.started) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const nextAt = this.store.getNextActiveRunAt();
    if (nextAt === undefined) {
      return;
    }
    const delay = Math.max(0, Math.min(nextAt - this.clock(), this.maxPollIntervalMs));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick();
    }, delay);
  }

  async tick(): Promise<void> {
    this.warmWorkdayCalendar();
    const now = this.clock();
    const dueJobs = this.store.listDueJobs(now);

    for (const job of dueJobs) {
      const due = job.nextRunAt;
      if (due === undefined) continue;

      const resolution = resolveDue(job.schedule, due, now, this.isWorkday);
      if (resolution.missed > 0) {
        this.store.saveRun({
          id: generateRunId(),
          jobId: job.id,
          trigger: "schedule",
          scheduledAt: due,
          startedAt: now,
          finishedAt: now,
          status: "missed",
          missedCount: resolution.missed,
        });
      }

      if (!resolution.run) {
        if (job.schedule.type === "at") {
          this.store.saveJob({
            ...job,
            state: "disabled",
            disabledReason: "missed_one_shot",
            nextRunAt: undefined,
            lastRunAt: now,
            lastStatus: "missed",
            updatedAt: now,
          });
          void this.safeNotify(
            job,
            `⏰ 定时任务「${job.name}」已错过\n计划时间：${job.schedule.at}\n原因：服务离线超过补跑窗口，一次性任务已自动停用。`
          );
        } else {
          this.store.saveJob({
            ...job,
            nextRunAt: resolution.next,
            lastRunAt: now,
            lastStatus: "missed",
            updatedAt: now,
          });
        }
        continue;
      }

      const updatedJob: ScheduledJob = {
        ...job,
        nextRunAt: resolution.next,
        updatedAt: now,
      };
      this.store.saveJob(updatedJob);

      if (this.store.hasRunningRun(job.id)) {
        this.store.saveRun({
          id: generateRunId(),
          jobId: job.id,
          trigger: "schedule",
          scheduledAt: due,
          startedAt: now,
          finishedAt: now,
          status: "skipped",
          skipReason: "overlap",
        });
        continue;
      }

      const trigger: ScheduledRunTrigger = resolution.missed > 0 || now - due > 60_000 ? "catch_up" : "schedule";
      this.trackExecution(this.executeJob(updatedJob, trigger, due));
    }

    this.reschedule();
  }

  /** Trigger a manual run immediately without changing the job's scheduled `nextRunAt`. */
  async runNow(jobId: string): Promise<ScheduledRun> {
    const job = this.store.getJob(jobId);
    if (!job) {
      throw new Error(`Scheduled job not found: ${jobId}`);
    }
    const now = this.clock();
    if (this.store.hasRunningRun(job.id)) {
      const skipped: ScheduledRun = {
        id: generateRunId(),
        jobId: job.id,
        trigger: "manual",
        scheduledAt: now,
        startedAt: now,
        finishedAt: now,
        status: "skipped",
        skipReason: "overlap",
      };
      this.store.saveRun(skipped);
      return skipped;
    }

    return await this.executeJob(job, "manual", now);
  }

  pauseJob(jobId: string): ScheduledJob {
    const job = this.store.getJob(jobId);
    if (!job) {
      throw new Error(`Scheduled job not found: ${jobId}`);
    }
    const now = this.clock();
    const updated: ScheduledJob = {
      ...job,
      state: "paused",
      nextRunAt: undefined,
      updatedAt: now,
    };
    this.store.saveJob(updated);
    this.reschedule();
    return updated;
  }

  resumeJob(jobId: string): ScheduledJob {
    const job = this.store.getJob(jobId);
    if (!job) {
      throw new Error(`Scheduled job not found: ${jobId}`);
    }
    const now = this.clock();
    const next = nextRunAt(job.schedule, now, this.isWorkday);
    if (job.schedule.type === "at" && next === undefined) {
      throw new Error("Cannot resume an expired one-shot job");
    }
    const updated: ScheduledJob = {
      ...job,
      state: "active",
      disabledReason: undefined,
      consecutiveFailures: 0,
      nextRunAt: next,
      updatedAt: now,
    };
    this.store.saveJob(updated);
    this.reschedule();
    return updated;
  }

  deleteJob(jobId: string): boolean {
    const controller = this.activeControllers.get(jobId);
    if (controller) {
      controller.abort();
    }
    const deleted = this.store.deleteJob(jobId);
    if (deleted) {
      this.reschedule();
    }
    return deleted;
  }

  private trackExecution(promise: Promise<ScheduledRun>): void {
    const wrapped = promise
      .then(() => undefined)
      .catch((err) => {
        this.logger.error("[Scheduler] unexpected execution error:", err);
      })
      .finally(() => {
        this.activePromises.delete(wrapped);
      });
    this.activePromises.add(wrapped);
  }

  private recoverInterruptedRuns(): void {
    const running = this.store.listRunningRuns();
    if (running.length === 0) return;

    const now = this.clock();
    for (const run of running) {
      this.store.saveRun({
        ...run,
        status: "failed",
        finishedAt: now,
        error: "interrupted by restart",
      });
      const job = this.store.getJob(run.jobId);
      if (!job) continue;

      const failures = job.consecutiveFailures + 1;
      const shouldDisable = failures >= MAX_CONSECUTIVE_FAILURES;
      const updatedJob: ScheduledJob = {
        ...job,
        lastRunAt: now,
        lastStatus: "failed",
        consecutiveFailures: failures,
        state: shouldDisable ? "disabled" : job.state,
        disabledReason: shouldDisable ? "failures" : job.disabledReason,
        nextRunAt: shouldDisable ? undefined : job.nextRunAt,
        updatedAt: now,
      };
      this.store.saveJob(updatedJob);
      this.logger.warn(
        `[Scheduler] recovered interrupted run ${run.id} for job ${job.id} (failures=${failures})`
      );
      if (shouldDisable) {
        void this.safeNotify(
          updatedJob,
          `⚠️ 定时任务「${job.name}」因进程重启中断，连续失败已达 ${failures} 次，已自动停用。`
        );
      }
    }
  }

  private async executeJob(
    job: ScheduledJob,
    trigger: ScheduledRunTrigger,
    scheduledAt: number
  ): Promise<ScheduledRun> {
    const startedAt = this.clock();
    const runId = generateRunId();

    const hasReachableTarget =
      job.targets.length > 0 && job.targets.some((t) => this.delivery.hasTarget(t));
    if (!hasReachableTarget) {
      const skipped: ScheduledRun = {
        id: runId,
        jobId: job.id,
        trigger,
        scheduledAt,
        startedAt,
        finishedAt: startedAt,
        status: "skipped",
        skipReason: "channel_unavailable",
        error: "No reachable delivery target registered",
      };
      this.store.saveRun(skipped);
      this.logger.warn(`[Scheduler] skipped job ${job.id}: no reachable delivery target`);
      return skipped;
    }

    const handler = this.handlers.get(job.taskType);
    if (!handler) {
      return this.finishFailure(
        job,
        {
          id: runId,
          jobId: job.id,
          trigger,
          scheduledAt,
          startedAt,
          status: "failed",
        },
        new Error(`No task handler registered for type "${job.taskType}"`),
        false
      );
    }

    const runningRun: ScheduledRun = {
      id: runId,
      jobId: job.id,
      trigger,
      scheduledAt,
      startedAt,
      status: "running",
    };
    this.store.saveRun(runningRun);

    const controller = new AbortController();
    this.activeControllers.set(job.id, controller);

    let timedOut = false;
    const timer =
      job.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, job.timeoutMs)
        : undefined;

    let currentStateData = job.stateData;
    const ctx: TaskExecutionContext = {
      job,
      run: runningRun,
      signal: controller.signal,
      lastResultSummary: job.lastResultSummary,
      getState: <T>() => currentStateData as T | undefined,
      setState: <T>(value: T) => {
        currentStateData = value;
        this.store.updateJobStateData(job.id, value, this.clock());
      },
    };

    try {
      const validatedConfig = handler.validateConfig(job.taskConfig);
      const result = await handler.execute(validatedConfig, ctx);

      const freshJob = this.store.getJob(job.id) ?? job;
      const isSilent = Boolean(result.silent || !result.output?.trim());

      let allDeliveriesFailed = false;
      let deliveryError: string | undefined;

      if (!isSilent && result.output) {
        const deliveryResults = await this.delivery.sendAll(freshJob.targets, result.output);
        const failedDeliveries = deliveryResults.filter((r) => !r.ok);
        if (failedDeliveries.length > 0) {
          allDeliveriesFailed = failedDeliveries.length === deliveryResults.length;
          this.logger.warn(
            `[Scheduler] job ${job.id} run ${runId}: ${failedDeliveries.length}/${deliveryResults.length} delivery target(s) failed:`,
            failedDeliveries.map((f) => f.error)
          );
          const reasons = failedDeliveries.map((f) => f.error ?? "unknown error").join("; ");
          deliveryError = truncate(
            allDeliveriesFailed
              ? `消息投递全部失败 (${failedDeliveries.length}/${deliveryResults.length}): ${reasons}`
              : `消息部分投递失败 (${failedDeliveries.length}/${deliveryResults.length}): ${reasons}`,
            MAX_ERROR_CHARS
          );
        }
      }

      const finishedAt = this.clock();

      if (allDeliveriesFailed) {
        const failedRun: ScheduledRun = {
          ...runningRun,
          finishedAt,
          status: "failed",
          silent: false,
          output: result.output ? truncate(result.output, MAX_OUTPUT_CHARS) : undefined,
          error: deliveryError,
        };
        this.store.saveRun(failedRun);

        const failures = freshJob.consecutiveFailures + 1;
        const isScheduledOneShot = freshJob.schedule.type === "at" && trigger !== "manual";
        const shouldDisable = isScheduledOneShot || failures >= MAX_CONSECUTIVE_FAILURES;

        this.store.saveJob({
          ...freshJob,
          state: shouldDisable ? "disabled" : freshJob.state,
          disabledReason: shouldDisable ? "failures" : freshJob.disabledReason,
          nextRunAt: shouldDisable ? undefined : freshJob.nextRunAt,
          lastRunAt: finishedAt,
          lastStatus: "failed",
          consecutiveFailures: failures,
          stateData: currentStateData,
          updatedAt: finishedAt,
        });

        this.logger.error(
          `[Scheduler] job ${job.id} (${job.name}) delivery failed in ${finishedAt - startedAt}ms: ${deliveryError}`
        );
        return failedRun;
      }

      const finalStatus = isSilent ? "silent" : "succeeded";
      const runOutput = result.output?.trim()
        ? result.output
        : isSilent && result.summary?.trim()
          ? result.summary.trim()
          : undefined;
      const completedRun: ScheduledRun = {
        ...runningRun,
        finishedAt,
        status: finalStatus,
        silent: isSilent,
        output: runOutput ? truncate(runOutput, MAX_OUTPUT_CHARS) : undefined,
        error: deliveryError,
      };
      this.store.saveRun(completedRun);

      const summarySource = result.summary ?? result.output;
      const nextSummary =
        !isSilent && summarySource
          ? truncate(summarySource.trim(), MAX_SUMMARY_CHARS)
          : freshJob.lastResultSummary;
      const shouldArchive = freshJob.schedule.type === "at" && trigger !== "manual";

      this.store.saveJob({
        ...freshJob,
        state: shouldArchive ? "archived" : freshJob.state,
        nextRunAt: shouldArchive ? undefined : freshJob.nextRunAt,
        lastRunAt: finishedAt,
        lastStatus: finalStatus,
        lastResultSummary: nextSummary,
        consecutiveFailures: 0,
        stateData: currentStateData,
        updatedAt: finishedAt,
      });

      this.logger.log(
        `[Scheduler] job ${job.id} (${job.name}) completed with status=${finalStatus} in ${finishedAt - startedAt}ms`
      );
      return completedRun;
    } catch (err) {
      return await this.finishFailure(job, runningRun, err, timedOut);
    } finally {
      if (timer) clearTimeout(timer);
      if (this.activeControllers.get(job.id) === controller) {
        this.activeControllers.delete(job.id);
      }
    }
  }

  private async finishFailure(
    job: ScheduledJob,
    run: ScheduledRun,
    err: unknown,
    timedOut: boolean
  ): Promise<ScheduledRun> {
    const finishedAt = this.clock();
    const status = timedOut ? "timed_out" : "failed";
    const message = truncate(
      timedOut
        ? `执行超时（超过 ${Math.round(job.timeoutMs / 1000)} 秒）`
        : err instanceof Error
          ? err.message
          : String(err),
      MAX_ERROR_CHARS
    );

    const failedRun: ScheduledRun = {
      ...run,
      finishedAt,
      status,
      error: message,
    };
    this.store.saveRun(failedRun);

    const freshJob = this.store.getJob(job.id) ?? job;
    const failures = freshJob.consecutiveFailures + 1;
    const shouldDisable = failures >= MAX_CONSECUTIVE_FAILURES;

    const updatedJob: ScheduledJob = {
      ...freshJob,
      state: shouldDisable ? "disabled" : freshJob.state,
      disabledReason: shouldDisable ? "failures" : freshJob.disabledReason,
      nextRunAt: shouldDisable ? undefined : freshJob.nextRunAt,
      lastRunAt: finishedAt,
      lastStatus: status,
      consecutiveFailures: failures,
      updatedAt: finishedAt,
    };
    this.store.saveJob(updatedJob);

    this.logger.error(`[Scheduler] job ${job.id} (${job.name}) ${status}: ${message}`);
    const notice = [
      `⚠️ 定时任务「${job.name}」执行失败`,
      `- 状态：${status === "timed_out" ? "超时" : "异常"}`,
      `- 原因：${message}`,
      shouldDisable
        ? `- 已连续失败 ${failures} 次，任务已自动停用。`
        : `- 当前连续失败：${failures}/${MAX_CONSECUTIVE_FAILURES}`,
    ].join("\n");
    await this.safeNotify(updatedJob, notice);

    return failedRun;
  }

  private async safeNotify(job: ScheduledJob, text: string): Promise<void> {
    if (job.targets.length === 0) return;
    try {
      await this.delivery.sendAll(job.targets, text);
    } catch (err) {
      this.logger.error(`[Scheduler] failed to notify for job ${job.id}:`, err);
    }
  }
}
