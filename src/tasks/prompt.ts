import { randomUUID } from "node:crypto";
import type { AgentBridge } from "../agent-bridge";
import type { HostToolServer } from "../mcp/host-tool-server";
import { isSuspiciousMemoryContent } from "../memory/rules";
import { inferMemoryContext } from "../memory/tools";
import type { SafetyGuard } from "../safety";
import type { TaskExecutionContext, TaskExecutionResult, TaskHandler } from "../scheduler/types";
import { formatCurrentTimeLine } from "../time";

export interface PromptTaskConfig {
  readonly prompt: string;
  readonly systemPromptFile?: string;
}

const MAX_PROMPT_CHARS = 2000;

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
  const systemPromptFile =
    typeof obj.systemPromptFile === "string" && obj.systemPromptFile.trim()
      ? obj.systemPromptFile.trim()
      : undefined;
  return { prompt, systemPromptFile };
}

export interface PromptTaskHandlerOptions {
  readonly agent: AgentBridge;
  readonly toolServer?: HostToolServer;
  readonly safety?: SafetyGuard;
}

export function createPromptTaskHandler(
  options: PromptTaskHandlerOptions
): TaskHandler<PromptTaskConfig> {
  return {
    type: "prompt",
    validateConfig: (raw) => validatePromptTaskConfig(raw, options.safety),
    async execute(config: PromptTaskConfig, ctx: TaskExecutionContext): Promise<TaskExecutionResult> {
      const turnId = randomUUID();
      let silent = false;

      const sections = [
        "[系统通知：这是一次无人值守的定时任务执行，本次回复将直接推送给用户，不要说“正在处理”等过程性话语。如果判断本次无需打扰用户，请调用 `mark_run_silent` 工具。]",
        "",
        `[任务名称] ${ctx.job.name}`,
        formatCurrentTimeLine(),
        "",
        "[任务指令]",
        config.prompt,
      ];

      if (ctx.lastResultSummary) {
        sections.push(
          "",
          "[上一次运行结果摘要（仅供参考，避免重复）]",
          ctx.lastResultSummary
        );
      }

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
