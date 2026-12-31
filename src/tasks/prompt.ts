import { randomUUID } from "node:crypto";
import type { AgentBridge } from "../agent-bridge";
import type { HostToolServer } from "../mcp/host-tool-server";
import { isSuspiciousMemoryContent } from "../memory/rules";
import { inferMemoryContext } from "../memory/tools";
import type { SafetyGuard } from "../safety";
import { DEFAULT_TIMEZONE } from "../scheduler/rules";
import type { TaskExecutionContext, TaskExecutionResult, TaskHandler } from "../scheduler/types";
import {
  formatDateInTimeZone,
  isStandardWeekday,
  parseYearMonthDay,
  type CnWorkdayCalendar,
} from "../scheduler/workday-calendar";
import { formatCurrentTimeLine, formatLocalDateTime } from "../time";

export interface PromptTaskConfig {
  readonly prompt: string;
  readonly systemPromptFile?: string;
  readonly code?: boolean;
}

export const SILENT_OUTPUT_MARKER = "[[SILENT]]";

const MAX_PROMPT_CHARS = 10_000;

function previousStandardWeekday(dateStr: string): string {
  const { year, month, day } = parseYearMonthDay(dateStr);
  const cursor = new Date(Date.UTC(year, month - 1, day));
  const pad2 = (n: number) => String(n).padStart(2, "0");
  for (let i = 0; i < 14; i++) {
    cursor.setUTCDate(cursor.getUTCDate() - 1);
    const candidate = `${cursor.getUTCFullYear()}-${pad2(cursor.getUTCMonth() + 1)}-${pad2(cursor.getUTCDate())}`;
    if (isStandardWeekday(candidate)) {
      return candidate;
    }
  }
  throw new Error(`No weekday found before ${dateStr}`);
}

function isSilentMarkerOutput(output: string): boolean {
  const normalized = output.trim().replace(/^`+|`+$/g, "").trim();
  return normalized === SILENT_OUTPUT_MARKER;
}

export function validatePromptTaskConfig(raw: unknown, safety?: SafetyGuard): PromptTaskConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("prompt task config must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const prompt = typeof obj.prompt === "string" ? obj.prompt.trim() : "";
  if (!prompt) {
    throw new Error("prompt must not be empty");
  }
  if (prompt.length > MAX_PROMPT_CHARS) {
    throw new Error(`prompt is too long (max ${MAX_PROMPT_CHARS} chars)`);
  }
  if (isSuspiciousMemoryContent(prompt)) {
    throw new Error("prompt contains suspicious instruction override patterns");
  }
  if (safety) {
    const check = safety.checkInbound(prompt);
    if (!check.allowed) {
      throw new Error(`prompt blocked by safety guard: ${check.reason ?? "disallowed"}`);
    }
  }
  if (obj.code !== undefined && typeof obj.code !== "boolean") {
    throw new Error("code must be a boolean");
  }
  const systemPromptFile =
    typeof obj.systemPromptFile === "string" && obj.systemPromptFile.trim()
      ? obj.systemPromptFile.trim()
      : undefined;
  return {
    prompt,
    systemPromptFile,
    ...(obj.code ? { code: true } : {}),
  };
}

export interface PromptTaskHandlerOptions {
  readonly agent: AgentBridge;
  readonly codeAgent?: AgentBridge;
  readonly toolServer?: HostToolServer;
  readonly safety?: SafetyGuard;
  readonly workdayCalendar?: Pick<CnWorkdayCalendar, "previousWorkday">;
  readonly clock?: () => number;
}

export function createPromptTaskHandler(
  options: PromptTaskHandlerOptions
): TaskHandler<PromptTaskConfig> {
  return {
    type: "prompt",
    validateConfig: (raw) => validatePromptTaskConfig(raw, options.safety),
    async execute(config: PromptTaskConfig, ctx: TaskExecutionContext): Promise<TaskExecutionResult> {
      const now = options.clock ? options.clock() : Date.now();
      const timeZone =
        ctx.job.schedule.type === "cron" ? ctx.job.schedule.timezone : DEFAULT_TIMEZONE;
      const isCodeMode = config.code === true;

      if (isCodeMode && !options.codeAgent) {
        throw new Error("Prompt task requires code agent, but no codeAgent is configured");
      }

      const notice = isCodeMode
        ? `[系统通知：这是一次无人值守的定时代码任务执行，你的最终回复将直接推送给用户，不要说“正在处理”等过程性话语。如果判断本次无需打扰用户，请仅输出单独一行 ${SILENT_OUTPUT_MARKER}，不要输出任何其他内容。]`
        : "[系统通知：这是一次无人值守的定时任务执行，本次回复将直接推送给用户，不要说“正在处理”等过程性话语。如果判断本次无需打扰用户，请调用 `mark_run_silent` 工具。]";

      const sections = [
        notice,
        "",
        `[任务名称] ${ctx.job.name}`,
        formatCurrentTimeLine(new Date(now), timeZone),
      ];

      if (ctx.job.lastRunAt !== undefined) {
        sections.push(
          `[上次运行时间] ${formatLocalDateTime(new Date(ctx.job.lastRunAt), timeZone)} ${timeZone}`
        );
      }

      if (ctx.job.schedule.type === "cron" && ctx.job.schedule.workdaysOnly) {
        const todayStr = formatDateInTimeZone(now, timeZone);
        const prevWorkday = options.workdayCalendar
          ? options.workdayCalendar.previousWorkday(todayStr)
          : previousStandardWeekday(todayStr);
        sections.push(`[上个工作日] ${prevWorkday}`);
      }

      sections.push("", "[任务指令]", config.prompt);

      if (!isCodeMode && ctx.lastResultSummary) {
        sections.push(
          "",
          "[上一次运行结果摘要（仅供参考，避免重复）]",
          ctx.lastResultSummary
        );
      }

      if (isCodeMode) {
        const output = await options.codeAgent!.ask(
          `scheduled-${ctx.job.id}-${ctx.run.id}`,
          sections.join("\n"),
          {
            ephemeral: true,
            signal: ctx.signal,
          }
        );
        if (isSilentMarkerOutput(output)) {
          return { silent: true };
        }
        return { output };
      }

      const turnId = randomUUID();
      let silent = false;

      if (options.toolServer) {
        const memCtx = ctx.job.sessionId ? inferMemoryContext(ctx.job.sessionId) : undefined;
        options.toolServer.registerTurn(turnId, {
          turnId,
          scope: "scheduled",
          sessionId: ctx.job.sessionId ?? ctx.job.id,
          systemPromptFile: config.systemPromptFile,
          memoryContext: memCtx,
          markSilent: () => {
            silent = true;
          },
        });
      }

      try {
        const output = await options.agent.ask(
          `scheduled-${ctx.job.id}-${ctx.run.id}`,
          sections.join("\n"),
          {
            systemPromptFile: config.systemPromptFile,
            ephemeral: true,
            signal: ctx.signal,
            turnId,
          }
        );

        if (silent) {
          return { silent: true };
        }
        return { output };
      } finally {
        options.toolServer?.unregisterTurn(turnId);
      }
    },
  };
}
