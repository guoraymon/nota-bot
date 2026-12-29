import { randomUUID } from "node:crypto";
import { isAbortError, type AgentBridge } from "./agent-bridge";
import type { HostToolServer, McpToolDefinition } from "./mcp/host-tool-server";

interface SessionTaskState {
  active?: {
    taskId: string;
    controller: AbortController;
  };
  lastTaskSessionId?: string;
}

export interface TaskAgentController {
  tools: McpToolDefinition[];
  cancel(sessionId: string): boolean;
  reset(sessionId: string): void;
  attachMain(mainAgent: AgentBridge, toolServer: HostToolServer): void;
}

/**
 * Manages background read-only code assistant tasks delegated from the main chat agent via MCP.
 * Supports cancelling, replacing in-flight queries, and resuming the last completed session.
 */
export function createTaskAgentController(taskAgent: AgentBridge): TaskAgentController {
  const sessionTasks = new Map<string, SessionTaskState>();
  let mainAgentRef: AgentBridge | undefined;
  let toolServerRef: HostToolServer | undefined;

  const cancel = (sessionId: string): boolean => {
    const state = sessionTasks.get(sessionId);
    if (!state?.active) {
      return false;
    }
    const { taskId, controller } = state.active;
    state.active = undefined;
    controller.abort();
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
        const taskSessionId =
          shouldContinue && state.lastTaskSessionId
            ? state.lastTaskSessionId
            : `code-assistant-${Date.now()}`;
        const controller = new AbortController();
        const activeEntry = { taskId: taskSessionId, controller };
        state.active = activeEntry;

        console.log(
          `[TaskAgent] started background task ${taskSessionId} for ${chatSessionId}${
            shouldContinue && state.lastTaskSessionId ? " (resumed)" : ""
          }${cancelledPrevious ? " (replaced previous)" : ""}`
        );

        // Run task agent in the background so pi's MCP call never hits the 60s tool timeout.
        void taskAgent
          .ask(taskSessionId, question, { signal: controller.signal })
          .then(async (findings) => {
            if (state.active === activeEntry) {
              state.active = undefined;
            }
            if (controller.signal.aborted) {
              return;
            }
            state.lastTaskSessionId = taskSessionId;

            if (!turnCtx?.onProgress || !mainAgentRef || !toolServerRef) {
              console.warn(
                `[TaskAgent] ${taskSessionId} finished, but no onProgress/mainAgent available to deliver result.`
              );
              return;
            }
            const synthesisPrompt = [
              "[系统通知：后台代码助手已完成刚才的查询，请直接用你的角色口吻把以下结论简洁自然地转述给用户，不要暴露本机盘符或完整绝对路径，也不要再次调用 ask_code_assistant]",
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
            console.error(`[TaskAgent] background task ${taskSessionId} failed:`, err);
            if (turnCtx?.onProgress) {
              try {
                await turnCtx.onProgress("抱歉，刚才后台查代码时出了点状况，稍后再试一下吧。");
              } catch (notifyErr) {
                console.error(`[TaskAgent] failed to notify error for ${taskSessionId}:`, notifyErr);
              }
            }
          });

        const prefix = cancelledPrevious ? "已中断上一个未完成的查询并重新受理" : "已受理";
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
