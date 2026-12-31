import { randomUUID } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { extname, join } from "node:path";
import {
  classifyTaskError,
  isAbortError,
  TaskExecutionError,
  type AgentBridge,
  type AgentRunMetrics,
  type TaskFailureKind,
} from "./agent-bridge";
import { MEDIA_DIR } from "./dingtalk-api";
import { formatStoryboardTag, parseStoryboardInfo } from "./media/types";
import type { HostToolServer, McpToolDefinition } from "./mcp/host-tool-server";

interface SessionTaskState {
  active?: {
    taskId: string;
    controller: AbortController;
    startedAt: number;
  };
  lastTaskSessionId?: string;
}

export interface TaskAgentControllerOptions {
  logDir?: string;
  retentionDays?: number;
  nowProvider?: () => Date;
  mediaDir?: string;
  creationNotice?: string;
}

export interface TaskAgentController {
  tools: McpToolDefinition[];
  cancel(sessionId: string): boolean;
  reset(sessionId: string): void;
  attachMain(mainAgent: AgentBridge, toolServer: HostToolServer): void;
}

type TaskAgentLogEvent =
  | {
      type: "started";
      taskId: string;
      sessionId: string;
      resumed: boolean;
      requestedContinue: boolean;
      replacedPrevious: boolean;
      imageCount: number;
      questionPreview: string;
    }
  | {
      type: "completed";
      taskId: string;
      sessionId: string;
      durationMs: number;
      findingsLength: number;
      numTurns?: number;
      costUsd?: number;
    }
  | {
      type: "cancelled";
      taskId: string;
      sessionId: string;
      durationMs: number;
    }
  | {
      type: "failed";
      taskId: string;
      sessionId: string;
      durationMs: number;
      errorKind: TaskFailureKind;
      error: string;
      numTurns?: number;
      costUsd?: number;
    };

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function pad3(n: number): string {
  return String(n).padStart(3, "0");
}

function formatLocalDate(now: Date): string {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

function formatLocalTimestamp(now: Date): string {
  const offsetMin = -now.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const absOffset = Math.abs(offsetMin);
  const offsetStr = `${sign}${pad2(Math.floor(absOffset / 60))}:${pad2(absOffset % 60)}`;
  return (
    `${formatLocalDate(now)}T` +
    `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}.${pad3(now.getMilliseconds())}` +
    offsetStr
  );
}

const LOG_FILENAME_RE = /^task-agent-(\d{4}-\d{2}-\d{2})\.jsonl$/;

function pruneOldLogs(logDir: string, now: Date, retentionDays: number): void {
  if (retentionDays <= 0) return;
  const cutoffMs = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) - retentionDays * 86_400_000;
  try {
    for (const entry of readdirSync(logDir)) {
      const match = LOG_FILENAME_RE.exec(entry);
      if (!match) continue;
      const [y, m, d] = match[1]!.split("-").map(Number);
      const fileDayMs = Date.UTC(y!, m! - 1, d!);
      if (fileDayMs < cutoffMs) {
        rmSync(join(logDir, entry), { force: true });
      }
    }
  } catch {
    // ignore cleanup failures
  }
}

function createTaskAgentLogger(
  logDir = "logs",
  nowProvider: () => Date = () => new Date(),
  retentionDays = 14
) {
  let dirReady = false;
  let lastPrunedDate: string | undefined;

  return {
    log(event: TaskAgentLogEvent): void {
      try {
        if (!dirReady) {
          mkdirSync(logDir, { recursive: true });
          dirReady = true;
        }
        const now = nowProvider();
        const dateKey = formatLocalDate(now);
        if (lastPrunedDate !== dateKey) {
          pruneOldLogs(logDir, now, retentionDays);
          lastPrunedDate = dateKey;
        }
        const filePath = join(logDir, `task-agent-${dateKey}.jsonl`);
        const record = {
          ts: formatLocalTimestamp(now),
          ...event,
        };
        appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
      } catch (err) {
        console.error("[TaskAgent] failed to write task log:", err);
      }
    },
  };
}

const TASK_SCOPE_REMINDER =
  "[核查提示：若问题涉及界面/前端渲染异常（如 undefined、NaN、占位符未替换、弹窗/排版表现）而当前授权目录不含对应前端/客户端源码，在服务端代码、语言包与配置中定向核查确认无相关拼接逻辑后请立即停止搜索，直接回复属于前端/客户端问题需前端排查，并附上已核对范围及相关接口/字段线索。]";

function formatTaskFailureReply(kind: TaskFailureKind): string {
  switch (kind) {
    case "max_turns":
      return "抱歉，刚才后台查代码时翻找轮次达到上限仍未定位到确切位置（可能涉及未授权的前端/其他仓库代码，或线索范围偏大）。可以补充一下具体模块、仓库或接口名再让我查。";
    case "max_budget":
      return "抱歉，刚才后台查代码已达到单次预算上限，尚未定位完所有细节。可以缩小排查范围或指定具体模块后再查。";
    case "timeout":
      return "抱歉，刚才后台查代码超时了，还没来得及整理完结论。可以缩小一下排查范围或补充关键词后重试。";
    case "cli_error":
      return "抱歉，刚才后台查代码时出了点状况，稍后再试一下吧。";
  }
}

function describeTaskFailureReason(kind: TaskFailureKind): string {
  switch (kind) {
    case "max_turns":
      return "翻找轮次达到上限仍未定位到确切位置（可能涉及未授权的前端/其他仓库代码，或排查范围偏大）";
    case "max_budget":
      return "单次查询达到预算上限，尚未定位完所有细节";
    case "timeout":
      return "查询耗时超出时限";
    case "cli_error":
      return "后台代码助手执行异常";
  }
}

function buildTaskFailureSynthesisPrompt(kind: TaskFailureKind): string {
  const reason = describeTaskFailureReason(kind);
  return `[系统通知：后台代码助手刚才的查询已失败并中止（原因：${reason}），当前已无正在运行的后台查询任务。请用简短自然的角色口吻告知用户这次查询未完成的原因，并建议补充更具体的线索/模块后重试；不要暴露本机盘符、完整路径或底层报错堆栈，也不要再次自动调用 ask_code_assistant]`;
}

function stageTaskImages(
  sourcePaths: readonly string[] | undefined,
  mediaDir: string,
  taskId: string
): string[] {
  if (!sourcePaths || sourcePaths.length === 0) {
    return [];
  }
  mkdirSync(mediaDir, { recursive: true });
  const runTag = randomUUID().slice(0, 8);
  const staged: string[] = [];
  for (let idx = 0; idx < sourcePaths.length; idx++) {
    const src = sourcePaths[idx];
    if (!src || !existsSync(src)) {
      continue;
    }
    const rawExt = extname(src);
    const ext = /^\.[a-zA-Z0-9]{1,8}$/.test(rawExt) ? rawExt : ".img";
    const storyboardInfo = parseStoryboardInfo(src);
    const storyboardTag = storyboardInfo ? formatStoryboardTag(storyboardInfo) : "";
    const dest = join(mediaDir, `task-${taskId}-${runTag}-${idx}${storyboardTag}${ext}`);
    try {
      copyFileSync(src, dest);
      staged.push(dest);
    } catch (err) {
      console.warn(`[TaskAgent] failed to stage image for ${taskId}:`, err);
    }
  }
  return staged;
}

function cleanupStagedImages(paths: readonly string[]): void {
  for (const filePath of paths) {
    try {
      rmSync(filePath, { force: true });
    } catch {
      // ignore cleanup errors
    }
  }
}

/**
 * Manages background read-only code assistant tasks delegated from the main chat agent via MCP.
 * Supports cancelling, replacing in-flight queries, and resuming the last completed session.
 */
export function createTaskAgentController(
  taskAgent: AgentBridge,
  options: TaskAgentControllerOptions = {}
): TaskAgentController {
  const sessionTasks = new Map<string, SessionTaskState>();
  const mediaDir = options.mediaDir ?? MEDIA_DIR;
  const logger = createTaskAgentLogger(
    options.logDir,
    options.nowProvider,
    options.retentionDays
  );
  let mainAgentRef: AgentBridge | undefined;
  let toolServerRef: HostToolServer | undefined;

  const cancel = (sessionId: string): boolean => {
    const state = sessionTasks.get(sessionId);
    if (!state?.active) {
      return false;
    }
    const { taskId, controller, startedAt } = state.active;
    state.active = undefined;
    controller.abort();
    logger.log({
      type: "cancelled",
      taskId,
      sessionId,
      durationMs: Math.max(0, Date.now() - startedAt),
    });
    console.log(`[TaskAgent] cancelled background task ${taskId} for ${sessionId}`);
    return true;
  };

  const reset = (sessionId: string): void => {
    cancel(sessionId);
    sessionTasks.delete(sessionId);
  };

  const tools: McpToolDefinition[] = [
    {
      name: "ask_code_assistant",
      scopes: ["chat"],
      description:
        "Submit a project codebase, game formula, config, or protocol lookup to the background read-only code research assistant. Automatically cancels any still-running background task in the same chat session. Set continue=true to resume the previous completed code-assistant session with follow-up context.",
      inputSchema: {
        type: "object",
        properties: {
          question: {
            type: "string",
            description:
              "Clear, self-contained question (or follow-up details when continue=true) to investigate in the project codebase.",
          },
          continue: {
            type: "boolean",
            description:
              "If true, resume the previous completed code-assistant session for this chat instead of starting fresh.",
          },
        },
        required: ["question"],
        additionalProperties: false,
      },
      handler: (args, turnCtx) => {
        const question = String(args.question ?? "").trim();
        if (!question) {
          throw new Error("question must not be empty");
        }
        const shouldContinue = args.continue === true;
        const chatSessionId = turnCtx?.sessionId ?? "unknown";

        let state = sessionTasks.get(chatSessionId);
        if (!state) {
          state = {};
          sessionTasks.set(chatSessionId, state);
        }

        const cancelledPrevious = cancel(chatSessionId);
        const resumed = Boolean(shouldContinue && state.lastTaskSessionId);
        const taskSessionId =
          resumed && state.lastTaskSessionId
            ? state.lastTaskSessionId
            : `code-assistant-${Date.now()}`;
        const startedAt = Date.now();
        const controller = new AbortController();
        const activeEntry = { taskId: taskSessionId, controller, startedAt };
        state.active = activeEntry;

        const stagedImages = stageTaskImages(turnCtx?.images, mediaDir, taskSessionId);

        logger.log({
          type: "started",
          taskId: taskSessionId,
          sessionId: chatSessionId,
          resumed,
          requestedContinue: shouldContinue,
          replacedPrevious: cancelledPrevious,
          imageCount: stagedImages.length,
          questionPreview: question.slice(0, 200),
        });
        console.log(
          `[TaskAgent] started background task ${taskSessionId} for ${chatSessionId}${
            resumed ? " (resumed)" : ""
          }${cancelledPrevious ? " (replaced previous)" : ""}${
            stagedImages.length > 0 ? ` [${stagedImages.length} image(s)]` : ""
          }`
        );

        const groupName = turnCtx?.actor?.groupName?.trim();
        const basePrompt = groupName ? `[来源群聊: ${groupName}]\n\n${question}` : question;
        const taskPrompt = `${basePrompt}\n\n${TASK_SCOPE_REMINDER}`;
        let runMetrics: AgentRunMetrics | undefined;

        // Run task agent in the background so pi's MCP call never hits the 60s tool timeout.
        void taskAgent
          .ask(taskSessionId, taskPrompt, {
            signal: controller.signal,
            images: stagedImages.length > 0 ? stagedImages : undefined,
            onRunMetrics: (metrics) => {
              runMetrics = metrics;
            },
          })
          .then(async (findings) => {
            if (state.active === activeEntry) {
              state.active = undefined;
            }
            if (controller.signal.aborted) {
              return;
            }
            state.lastTaskSessionId = taskSessionId;
            logger.log({
              type: "completed",
              taskId: taskSessionId,
              sessionId: chatSessionId,
              durationMs: Math.max(0, Date.now() - startedAt),
              findingsLength: findings.length,
              ...(runMetrics?.numTurns !== undefined ? { numTurns: runMetrics.numTurns } : {}),
              ...(runMetrics?.costUsd !== undefined ? { costUsd: runMetrics.costUsd } : {}),
            });

            if (!turnCtx?.onProgress || !mainAgentRef || !toolServerRef) {
              console.warn(
                `[TaskAgent] ${taskSessionId} finished, but no onProgress/mainAgent available to deliver result.`
              );
              return;
            }
            const synthesisPrompt = [
              "[系统通知：后台代码助手已完成刚才的查询，请直接用你的角色口吻把以下结论简洁自然地转述给用户，不要暴露本机盘符或完整绝对路径，也不要再次调用 ask_code_assistant；若结论中包含供用户直接复制的代码块（如修复提示词或代码片段），请用简短角色口吻引出后**原样保留整个代码块**（包括其中的项目内相对路径、符号名与约束），不要改写或精简]",
              "",
              findings,
            ].join("\n");
            const synthTurnId = randomUUID();
            toolServerRef.registerTurn(synthTurnId, {
              turnId: synthTurnId,
              scope: "chat",
              sessionId: chatSessionId,
              systemPromptFile: turnCtx.systemPromptFile,
              memoryContext: turnCtx.memoryContext,
              deliveryTarget: turnCtx.deliveryTarget,
              actor: turnCtx.actor,
            });
            try {
              const finalReply = await mainAgentRef.ask(chatSessionId, synthesisPrompt, {
                systemPromptFile: turnCtx.systemPromptFile,
                turnId: synthTurnId,
              });
              await turnCtx.onProgress(finalReply);
            } finally {
              toolServerRef.unregisterTurn(synthTurnId);
            }
          })
          .catch(async (err) => {
            if (state.active === activeEntry) {
              state.active = undefined;
            }
            if (isAbortError(err) || controller.signal.aborted) {
              return;
            }
            const { kind, detail } = classifyTaskError(err);
            const metrics =
              runMetrics ?? (err instanceof TaskExecutionError ? err.metrics : undefined);
            logger.log({
              type: "failed",
              taskId: taskSessionId,
              sessionId: chatSessionId,
              durationMs: Math.max(0, Date.now() - startedAt),
              errorKind: kind,
              error: detail,
              ...(metrics?.numTurns !== undefined ? { numTurns: metrics.numTurns } : {}),
              ...(metrics?.costUsd !== undefined ? { costUsd: metrics.costUsd } : {}),
            });
            console.error(`[TaskAgent] background task ${taskSessionId} failed (${kind}):`, err);
            if (turnCtx?.onProgress) {
              let replyToSend = formatTaskFailureReply(kind);
              if (mainAgentRef && toolServerRef) {
                const synthTurnId = randomUUID();
                toolServerRef.registerTurn(synthTurnId, {
                  turnId: synthTurnId,
                  scope: "chat",
                  sessionId: chatSessionId,
                  systemPromptFile: turnCtx.systemPromptFile,
                  memoryContext: turnCtx.memoryContext,
                  deliveryTarget: turnCtx.deliveryTarget,
                  actor: turnCtx.actor,
                });
                try {
                  replyToSend = await mainAgentRef.ask(
                    chatSessionId,
                    buildTaskFailureSynthesisPrompt(kind),
                    {
                      systemPromptFile: turnCtx.systemPromptFile,
                      turnId: synthTurnId,
                    }
                  );
                } catch (synthErr) {
                  console.warn(
                    `[TaskAgent] failed to synthesize error reply via main agent for ${taskSessionId}, using fallback:`,
                    synthErr
                  );
                } finally {
                  toolServerRef.unregisterTurn(synthTurnId);
                }
              }
              try {
                await turnCtx.onProgress(replyToSend);
              } catch (notifyErr) {
                console.error(`[TaskAgent] failed to notify error for ${taskSessionId}:`, notifyErr);
              }
            }
          })
          .finally(() => {
            cleanupStagedImages(stagedImages);
          });

        const notice = options.creationNotice?.trim();
        if (notice) {
          turnCtx?.onSubtaskNotice?.(notice);
        }
        const prefix = cancelledPrevious
          ? "已中断上一个未完成的查询并重新受理"
          : shouldContinue && !resumed
            ? "未找到可续接的上次查询上下文，已按新查询受理"
            : "已受理";
        return `${prefix}：后台代码助手已开始查阅，查完后会自动推送给你整理回复。请先用简短自然的角色口吻告知用户正在查询中。`;
      },
    },
    {
      name: "cancel_code_assistant",
      scopes: ["chat"],
      description: "Cancel the currently running background code research task for this chat session.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      handler: (_args, turnCtx) => {
        const chatSessionId = turnCtx?.sessionId ?? "unknown";
        const cancelled = cancel(chatSessionId);
        return cancelled
          ? "已中断当前正在运行的后台代码查询任务。请简短告知用户已停止。"
          : "当前没有正在运行的后台代码查询任务。";
      },
    },
  ];

  return {
    tools,
    cancel,
    reset,
    attachMain(mainAgent, toolServer) {
      mainAgentRef = mainAgent;
      toolServerRef = toolServer;
    },
  };
}
