import { randomBytes } from "node:crypto";
import type { McpToolDefinition, McpTurnContext } from "../mcp/host-tool-server";
import type { SafetyGuard } from "../safety";
import { validatePromptTaskConfig } from "../tasks/prompt";
import {
  DEFAULT_JOB_TIMEOUT_MS,
  DEFAULT_TIMEZONE,
  formatScheduleRule,
  nextRunAt,
  upcomingRuns,
  validateRule,
} from "./rules";
import type { Scheduler } from "./scheduler";
import type { ScheduleStore } from "./store";
import type { DeliveryTarget, ScheduledJob, ScheduleRule } from "./types";
import type { CnWorkdayCalendar } from "./workday-calendar";

const MAX_ACTIVE_CHAT_JOBS_PER_SESSION = 10;
const DEFAULT_HISTORY_LIMIT = 5;
const MAX_HISTORY_LIMIT = 20;
const SINGLE_RUN_MAX_OUTPUT_CHARS = 4000;
const MULTI_RUN_TOTAL_OUTPUT_CHARS = 6000;
const MIN_PER_RUN_OUTPUT_CHARS = 400;
const MAX_MULTI_RUN_OUTPUT_CHARS = 1500;

export interface ScheduleToolsOptions {
  readonly store: ScheduleStore;
  readonly scheduler: Scheduler;
  readonly workdayCalendar?: CnWorkdayCalendar;
  readonly safety?: SafetyGuard;
  readonly maxActivePerSession?: number;
  readonly codeAgentEnabled?: boolean;
  readonly clock?: () => number;
}

function generateJobId(): string {
  return `job_${randomBytes(4).toString("hex")}`;
}

function formatTs(ts: number, timeZone: string): string {
  return new Date(ts).toLocaleString("zh-CN", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function parseRuleInput(raw: unknown): ScheduleRule {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("schedule must be an object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.type === "at") {
    return { type: "at", at: String(obj.at ?? "").trim() };
  }
  if (obj.type === "cron") {
    if (obj.workdaysOnly !== undefined && typeof obj.workdaysOnly !== "boolean") {
      throw new Error("schedule.workdaysOnly must be a boolean");
    }
    return {
      type: "cron",
      expr: String(obj.expr ?? "").trim(),
      timezone:
        typeof obj.timezone === "string" && obj.timezone.trim()
          ? obj.timezone.trim()
          : DEFAULT_TIMEZONE,
      ...(obj.workdaysOnly ? { workdaysOnly: true } : {}),
    };
  }
  throw new Error('schedule.type must be "cron" or "at"');
}

function sameDeliveryTarget(a: DeliveryTarget, b: DeliveryTarget): boolean {
  if (a.channel !== b.channel || a.isGroup !== b.isGroup) return false;
  if (a.channelKey && b.channelKey && a.channelKey !== b.channelKey) return false;
  if (a.channel === "dingtalk" && b.channel === "dingtalk") {
    return a.isGroup
      ? Boolean(a.conversationId && a.conversationId === b.conversationId)
      : Boolean(a.userId && a.userId === b.userId);
  }
  if (a.channel === "qq" && b.channel === "qq") {
    return Boolean(a.targetId && a.targetId === b.targetId);
  }
  return false;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n...(已截断)`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}

function isJobVisibleToSession(job: ScheduledJob, ctx: McpTurnContext): boolean {
  if (job.sessionId === ctx.sessionId) return true;
  if (
    job.source === "config" &&
    ctx.deliveryTarget &&
    job.targets.some((t) => sameDeliveryTarget(t, ctx.deliveryTarget!))
  ) {
    return true;
  }
  return false;
}

function canMutateJob(job: ScheduledJob, ctx: McpTurnContext): boolean {
  if (job.source !== "chat") return false;
  if (job.sessionId !== ctx.sessionId) return false;
  if (ctx.actor?.isOwner) return true;
  if (!ctx.actor?.isGroup) return true;
  if (!job.creatorUserId) return true;
  return Boolean(ctx.actor?.userId && ctx.actor.userId === job.creatorUserId);
}

export function createScheduleTools(options: ScheduleToolsOptions): McpToolDefinition[] {
  const maxActive = options.maxActivePerSession ?? MAX_ACTIVE_CHAT_JOBS_PER_SESSION;
  const clock = options.clock ?? (() => Date.now());
  const isWorkday = options.workdayCalendar
    ? (ts: number, tz: string) => options.workdayCalendar!.isWorkdayAt(ts, tz)
    : undefined;

  return [
    {
      name: "schedule_create",
      scopes: ["chat"],
      description:
        "Create a recurring (cron) or one-shot (at) scheduled reminder/prompt bound to the current chat session. The prompt must be self-contained because scheduled runs have no chat history. Always restate the resolved time and timezone to the user.",
      inputSchema: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "Short display name for the job.",
          },
          schedule: {
            type: "object",
            description:
              'Schedule rule: { "type": "cron", "expr": "30 9 * * *", "timezone": "Asia/Shanghai", "workdaysOnly": true } or { "type": "at", "at": "2026-12-30T09:30:00+08:00" }.',
            properties: {
              type: { type: "string", enum: ["cron", "at"] },
              expr: { type: "string", description: "5-field cron expression (required for cron)." },
              timezone: { type: "string", description: "IANA timezone, defaults to host timezone." },
              workdaysOnly: {
                type: "boolean",
                description:
                  "If true (cron only), run only on China statutory workdays (skipping weekends and holidays, including makeup workdays).",
              },
              at: { type: "string", description: "ISO 8601 datetime string (required for at)." },
            },
            required: ["type"],
            additionalProperties: false,
          },
          prompt: {
            type: "string",
            description: "Self-contained instruction to execute when the job fires.",
          },
          code: {
            type: "boolean",
            description:
              "If true, execute the prompt with the read-only code assistant (can inspect repositories and run read-only git commands such as git fetch/log/diff/show).",
          },
        },
        required: ["name", "schedule", "prompt"],
        additionalProperties: false,
      },
      handler: (args, ctx) => {
        if (!ctx?.deliveryTarget) {
          return "当前会话不支持主动推送（缺少投递目标标识，例如钉钉单聊需提供 senderStaffId），无法创建定时任务。";
        }
        const name = typeof args.name === "string" ? args.name.trim() : "";
        if (!name) {
          return "创建失败：任务名称不能为空。";
        }

        if (args.code !== undefined && typeof args.code !== "boolean") {
          return "创建失败：code 必须是布尔值。";
        }
        if (args.code === true && !options.codeAgentEnabled) {
          return "创建失败：当前未启用代码助手，无法创建代码模式（code）定时任务。";
        }

        const activeCount = options.store.listJobs({
          source: "chat",
          sessionId: ctx.sessionId,
          state: "active",
        }).length;
        if (activeCount >= maxActive) {
          return `创建失败：当前会话最多只能有 ${maxActive} 个活跃定时任务，请先删除或暂停旧任务。`;
        }

        const now = clock();
        let rule: ScheduleRule;
        let promptCfg: { prompt: string; systemPromptFile?: string; code?: boolean };
        try {
          rule = parseRuleInput(args.schedule);
          validateRule(rule, { now, isWorkday });
          promptCfg = validatePromptTaskConfig(
            {
              prompt: args.prompt,
              systemPromptFile: ctx.systemPromptFile,
              code: args.code === true ? true : undefined,
            },
            options.safety
          );
        } catch (err) {
          return `创建失败：${err instanceof Error ? err.message : String(err)}`;
        }

        const next = nextRunAt(rule, now, isWorkday);
        const job: ScheduledJob = {
          id: generateJobId(),
          name,
          source: "chat",
          taskType: "prompt",
          taskConfig: {
            prompt: promptCfg.prompt,
            ...(promptCfg.systemPromptFile ? { systemPromptFile: promptCfg.systemPromptFile } : {}),
            ...(promptCfg.code ? { code: true } : {}),
          },
          sessionId: ctx.sessionId,
          creatorUserId: ctx.actor?.userId,
          targets: [ctx.deliveryTarget],
          schedule: rule,
          timeoutMs: DEFAULT_JOB_TIMEOUT_MS,
          state: "active",
          nextRunAt: next,
          consecutiveFailures: 0,
          createdAt: now,
          updatedAt: now,
        };

        options.store.saveJob(job);
        options.scheduler.reschedule();

        const tz = rule.type === "cron" ? rule.timezone : DEFAULT_TIMEZONE;
        const preview = upcomingRuns(rule, now, 3, isWorkday).map((ts) => formatTs(ts, tz));
        const lines = [
          `已创建定时任务 (${job.id})「${job.name}」`,
          `- 规则：${formatScheduleRule(rule)}`,
        ];
        if (promptCfg.code) {
          lines.push("- 模式：代码助手");
        }
        lines.push(
          `- 接下来触发：${preview.join(" / ") || "无"}`,
          "请用自然语言向用户复述确认任务内容、时间与时区。"
        );
        return lines.join("\n");
      },
    },
    {
      name: "schedule_list",
      scopes: ["chat"],
      annotations: { readOnlyHint: true },
      description: "List scheduled jobs belonging to the current chat session.",
      inputSchema: {
        type: "object",
        properties: {
          includeArchived: {
            type: "boolean",
            description: "Include archived one-shot jobs (default false).",
          },
        },
        additionalProperties: false,
      },
      handler: (args, ctx) => {
        if (!ctx) {
          return "当前缺少会话上下文，无法查询定时任务。";
        }
        const includeArchived = args.includeArchived === true;
        const jobs = options.store
          .listJobs()
          .filter((j) => {
            if (!includeArchived && j.state === "archived") return false;
            return isJobVisibleToSession(j, ctx);
          });

        if (jobs.length === 0) {
          return "当前会话没有定时任务。";
        }

        return jobs
          .map((j) => {
            const tz = j.schedule.type === "cron" ? j.schedule.timezone : DEFAULT_TIMEZONE;
            const nextStr = j.nextRunAt ? formatTs(j.nextRunAt, tz) : "无";
            const isCode = j.taskType === "prompt" && j.taskConfig.code === true;
            const meta =
              j.source === "config"
                ? `${j.state} · 配置/只读 · ${j.taskType}${isCode ? "/code" : ""}`
                : isCode
                  ? `${j.state} · code`
                  : `${j.state}`;
            return `- (${j.id}) 「${j.name}」 [${meta}] ${formatScheduleRule(j.schedule)} | 下次：${nextStr} | 最近：${j.lastStatus ?? "未运行"}`;
          })
          .join("\n");
      },
    },
    {
      name: "schedule_get",
      scopes: ["chat"],
      annotations: { readOnlyHint: true },
      description:
        "Inspect full details and complete prompt text of a scheduled job visible to the current chat session. Always call this before editing an existing prompt so no rules are lost.",
      inputSchema: {
        type: "object",
        properties: {
          id: {
            type: "string",
            description: "Job ID to inspect.",
          },
        },
        required: ["id"],
        additionalProperties: false,
      },
      handler: (args, ctx) => {
        if (!ctx) {
          return "当前缺少会话上下文，无法查询定时任务详情。";
        }
        const id = typeof args.id === "string" ? args.id.trim() : "";
        if (!id) {
          return "请提供定时任务 ID（可先调用 schedule_list 查询）。";
        }
        const job = options.store.getJob(id);
        if (!job || !isJobVisibleToSession(job, ctx)) {
          return `未找到当前会话的定时任务：${id}`;
        }

        const tz = job.schedule.type === "cron" ? job.schedule.timezone : DEFAULT_TIMEZONE;
        const isCode = job.taskType === "prompt" && job.taskConfig.code === true;
        const lines = [
          `定时任务 (${job.id})「${job.name}」`,
          `- 状态：${job.state}${job.source === "config" ? "（配置/只读）" : ""}`,
          `- 类型：${job.taskType}${isCode ? "（代码模式）" : ""}`,
          `- 规则：${formatScheduleRule(job.schedule)}`,
          `- 下次触发：${job.nextRunAt ? formatTs(job.nextRunAt, tz) : "无"}`,
          `- 最近运行：${job.lastRunAt ? `${formatTs(job.lastRunAt, tz)} (${job.lastStatus ?? "未知"})` : "未运行"}`,
        ];

        if (job.taskType === "prompt" && typeof job.taskConfig.prompt === "string") {
          lines.push("", "提示词：", job.taskConfig.prompt);
        } else {
          lines.push("", "任务配置：", JSON.stringify(job.taskConfig, null, 2));
        }

        if (job.lastResultSummary?.trim()) {
          lines.push("", `上次结果摘要：${job.lastResultSummary.trim()}`);
        }
        return lines.join("\n");
      },
    },
    {
      name: "schedule_history",
      scopes: ["chat"],
      annotations: { readOnlyHint: true },
      description:
        "Inspect recent execution history, output, and error details of a scheduled job visible to the current chat session (including archived one-shot jobs and read-only config jobs targeting this conversation). Call schedule_list first to confirm the exact job ID.",
      inputSchema: {
        type: "object",
        properties: {
          id: {
            type: "string",
            description: "Job ID to inspect.",
          },
          limit: {
            type: "number",
            description: "Maximum number of recent runs to return (1-20, default 5).",
          },
        },
        required: ["id"],
        additionalProperties: false,
      },
      handler: (args, ctx) => {
        if (!ctx) {
          return "当前缺少会话上下文，无法查询定时任务运行记录。";
        }
        const id = typeof args.id === "string" ? args.id.trim() : "";
        if (!id) {
          return "请提供定时任务 ID（可先调用 schedule_list 查询）。";
        }
        const job = options.store.getJob(id);
        if (!job || !isJobVisibleToSession(job, ctx)) {
          return `未找到当前会话的定时任务：${id}`;
        }

        const rawLimit = args.limit;
        const limit =
          typeof rawLimit === "number" && Number.isFinite(rawLimit)
            ? Math.min(MAX_HISTORY_LIMIT, Math.max(1, Math.floor(rawLimit)))
            : DEFAULT_HISTORY_LIMIT;

        const runs = options.store.listRuns(job.id, limit);
        if (runs.length === 0) {
          return `定时任务 (${job.id})「${job.name}」暂无运行记录。`;
        }

        const tz = job.schedule.type === "cron" ? job.schedule.timezone : DEFAULT_TIMEZONE;
        const maxOutputPerRun =
          runs.length === 1
            ? SINGLE_RUN_MAX_OUTPUT_CHARS
            : Math.max(
                MIN_PER_RUN_OUTPUT_CHARS,
                Math.min(
                  MAX_MULTI_RUN_OUTPUT_CHARS,
                  Math.floor(MULTI_RUN_TOTAL_OUTPUT_CHARS / runs.length)
                )
              );

        const header = `定时任务 (${job.id})「${job.name}」最近 ${runs.length} 次运行记录（当前状态：${job.state}，类型：${job.taskType}）：`;
        const blocks = runs.map((run, i) => {
          const metaParts = [
            `[${i + 1}] ${formatTs(run.startedAt ?? run.scheduledAt, tz)}`,
            `状态：${run.status}`,
            `触发：${run.trigger}`,
          ];
          if (run.startedAt !== undefined && run.finishedAt !== undefined) {
            metaParts.push(`耗时：${formatDuration(run.finishedAt - run.startedAt)}`);
          }
          if (run.skipReason) {
            metaParts.push(`跳过原因：${run.skipReason}`);
          }
          if (run.missedCount !== undefined) {
            metaParts.push(`漏跑次数：${run.missedCount}`);
          }

          const lines = [metaParts.join(" | ")];
          if (run.error) {
            lines.push(`  错误：${run.error}`);
          }
          if (run.output?.trim()) {
            const label = run.status === "silent" ? "说明（未推送）" : "内容";
            lines.push(`  ${label}：${truncateText(run.output.trim(), maxOutputPerRun)}`);
          } else if (run.status === "silent") {
            lines.push("  说明：静默完成（未推送消息）");
          }
          return lines.join("\n");
        });

        return [header, ...blocks].join("\n");
      },
    },
    {
      name: "schedule_update",
      scopes: ["chat"],
      description:
        "Update, pause, or resume a chat-created scheduled job in the current session. Call schedule_list first to confirm the exact job ID.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Job ID to update." },
          name: { type: "string", description: "New display name." },
          schedule: {
            type: "object",
            properties: {
              type: { type: "string", enum: ["cron", "at"] },
              expr: { type: "string" },
              timezone: { type: "string" },
              workdaysOnly: { type: "boolean" },
              at: { type: "string" },
            },
            required: ["type"],
            additionalProperties: false,
          },
          prompt: { type: "string", description: "New self-contained prompt." },
          code: {
            type: "boolean",
            description: "Switch whether this prompt task runs with the read-only code assistant.",
          },
          state: { type: "string", enum: ["active", "paused"] },
        },
        required: ["id"],
        additionalProperties: false,
      },
      handler: (args, ctx) => {
        if (!ctx) {
          return "当前缺少会话上下文，无法修改定时任务。";
        }
        const id = typeof args.id === "string" ? args.id.trim() : "";
        const job = options.store.getJob(id);
        if (!job || job.sessionId !== ctx.sessionId) {
          return `未找到当前会话的定时任务：${id}`;
        }
        if (!canMutateJob(job, ctx)) {
          return "没有权限修改该定时任务（仅创建者或管理员可操作）。";
        }

        const now = clock();
        let schedule = job.schedule;
        let taskConfig = job.taskConfig;
        let name = job.name;
        let state = job.state;

        try {
          if (args.name !== undefined) {
            const trimmed = String(args.name).trim();
            if (!trimmed) throw new Error("任务名称不能为空");
            name = trimmed;
          }
          if (args.schedule !== undefined) {
            schedule = parseRuleInput(args.schedule);
            validateRule(schedule, { now, isWorkday });
          }
          if (args.code !== undefined) {
            if (typeof args.code !== "boolean") {
              throw new Error("code 必须是布尔值");
            }
            if (args.code === true && !options.codeAgentEnabled) {
              throw new Error("当前未启用代码助手，无法启用代码模式（code）");
            }
          }
          if (args.prompt !== undefined || args.code !== undefined) {
            const nextCode =
              args.code !== undefined ? args.code : job.taskConfig.code === true;
            const validated = validatePromptTaskConfig(
              {
                prompt: args.prompt !== undefined ? args.prompt : job.taskConfig.prompt,
                systemPromptFile: job.taskConfig.systemPromptFile,
                code: nextCode ? true : undefined,
              },
              options.safety
            );
            const rest: Record<string, unknown> = { ...taskConfig };
            delete rest.code;
            taskConfig = {
              ...rest,
              prompt: validated.prompt,
              ...(validated.code ? { code: true } : {}),
            };
          }
          if (args.state === "active" || args.state === "paused") {
            state = args.state;
          }
        } catch (err) {
          return `修改失败：${err instanceof Error ? err.message : String(err)}`;
        }

        const next = state === "active" ? nextRunAt(schedule, now, isWorkday) : undefined;
        options.store.saveJob({
          ...job,
          name,
          schedule,
          taskConfig,
          state,
          disabledReason: state === "active" ? undefined : job.disabledReason,
          consecutiveFailures: state === "active" ? 0 : job.consecutiveFailures,
          nextRunAt: next,
          updatedAt: now,
        });
        options.scheduler.reschedule();

        const tz = schedule.type === "cron" ? schedule.timezone : DEFAULT_TIMEZONE;
        return `已更新定时任务 (${job.id})「${name}」，状态：${state}，下次触发：${next ? formatTs(next, tz) : "无"}`;
      },
    },
    {
      name: "schedule_delete",
      scopes: ["chat"],
      annotations: { destructiveHint: true },
      description:
        "Delete a chat-created scheduled job in the current session. Call schedule_list first to confirm the exact job ID.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Job ID to delete." },
        },
        required: ["id"],
        additionalProperties: false,
      },
      handler: (args, ctx) => {
        if (!ctx) {
          return "当前缺少会话上下文，无法删除定时任务。";
        }
        const id = typeof args.id === "string" ? args.id.trim() : "";
        const job = options.store.getJob(id);
        if (!job || job.sessionId !== ctx.sessionId) {
          return `未找到当前会话的定时任务：${id}`;
        }
        if (!canMutateJob(job, ctx)) {
          return "没有权限删除该定时任务（仅创建者或管理员可操作）。";
        }
        options.scheduler.deleteJob(id);
        return `已删除定时任务 (${id})「${job.name}」。`;
      },
    },
    {
      name: "schedule_run",
      scopes: ["chat"],
      description:
        "Trigger an immediate test run of a scheduled job in the current session (runs asynchronously in the background).",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Job ID to test-run now." },
        },
        required: ["id"],
        additionalProperties: false,
      },
      handler: (args, ctx) => {
        if (!ctx) {
          return "当前缺少会话上下文，无法试跑定时任务。";
        }
        const id = typeof args.id === "string" ? args.id.trim() : "";
        const job = options.store.getJob(id);
        if (!job || job.sessionId !== ctx.sessionId) {
          return `未找到当前会话的定时任务：${id}`;
        }
        if (!canMutateJob(job, ctx)) {
          return "没有权限试跑该定时任务。";
        }
        void options.scheduler.runNow(id).catch((err) => {
          console.error(`[ScheduleTools] manual run failed for ${id}:`, err);
        });
        return `已触发定时任务 (${id})「${job.name}」的立即试跑，结果会直接推送到本会话。`;
      },
    },
    {
      name: "mark_run_silent",
      scopes: ["scheduled"],
      description:
        "Declare that this scheduled run has nothing worth notifying the user about; the final reply will not be delivered.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      handler: (_args, ctx) => {
        ctx?.markSilent?.();
        return "已标记本次定时运行为静默（不会向用户发送消息）。";
      },
    },
  ];
}
