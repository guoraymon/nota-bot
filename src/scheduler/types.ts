export type ScheduleRule =
  | {
      readonly type: "cron";
      readonly expr: string;
      readonly timezone: string;
      readonly workdaysOnly?: boolean;
    }
  | { readonly type: "at"; readonly at: string };

export type DeliveryTarget =
  | {
      readonly channel: "dingtalk";
      readonly channelKey?: string;
      readonly isGroup: boolean;
      readonly robotCode?: string;
      readonly conversationId?: string;
      readonly userId?: string;
      readonly systemPromptFile?: string;
    }
  | {
      readonly channel: "qq";
      readonly channelKey?: string;
      readonly isGroup: boolean;
      readonly targetId: string;
      readonly systemPromptFile?: string;
    };

export type ScheduledJobSource = "config" | "chat";
export type ScheduledJobState = "active" | "paused" | "disabled" | "archived";
export type ScheduledJobDisabledReason = "failures" | "missed_one_shot";

export type ScheduledRunStatus =
  | "running"
  | "succeeded"
  | "silent"
  | "skipped"
  | "missed"
  | "failed"
  | "timed_out";

export type ScheduledRunTrigger = "schedule" | "manual" | "catch_up";
export type ScheduledRunSkipReason = "overlap" | "channel_unavailable";

export interface ScheduledJob {
  readonly id: string;
  readonly name: string;
  readonly source: ScheduledJobSource;
  readonly taskType: string;
  readonly taskConfig: Record<string, unknown>;
  readonly sessionId?: string;
  readonly creatorUserId?: string;
  readonly targets: readonly DeliveryTarget[];
  readonly schedule: ScheduleRule;
  readonly timeoutMs: number;
  readonly state: ScheduledJobState;
  readonly disabledReason?: ScheduledJobDisabledReason;
  readonly nextRunAt?: number;
  readonly lastRunAt?: number;
  readonly lastStatus?: ScheduledRunStatus;
  readonly lastResultSummary?: string;
  readonly consecutiveFailures: number;
  readonly stateData?: unknown;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ScheduledRun {
  readonly id: string;
  readonly jobId: string;
  readonly trigger: ScheduledRunTrigger;
  readonly scheduledAt: number;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly status: ScheduledRunStatus;
  readonly skipReason?: ScheduledRunSkipReason;
  readonly missedCount?: number;
  readonly output?: string;
  readonly error?: string;
  readonly silent?: boolean;
}

export interface ConfigScheduledJobSpec {
  readonly id: string;
  readonly name: string;
  readonly enabled?: boolean;
  readonly type: string;
  readonly schedule: ScheduleRule;
  readonly timeoutMs?: number;
  readonly targets: readonly DeliveryTarget[];
  readonly config: Record<string, unknown>;
}

export interface TaskExecutionContext {
  readonly job: ScheduledJob;
  readonly run: ScheduledRun;
  readonly signal: AbortSignal;
  readonly lastResultSummary?: string;
  getState<T>(): T | undefined;
  setState<T>(value: T): void;
}

export interface TaskExecutionResult {
  readonly silent?: boolean;
  readonly output?: string;
  readonly summary?: string;
}

export interface TaskHandler<TConfig = unknown> {
  readonly type: string;
  validateConfig(config: unknown): TConfig;
  execute(config: TConfig, ctx: TaskExecutionContext): Promise<TaskExecutionResult>;
}
