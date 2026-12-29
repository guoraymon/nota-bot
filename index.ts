import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { QQBot } from "@tencent-connect/qqbot-nodejs";
import { AdminServer } from "./src/admin-server";
import { isAbortError, type AgentBridge } from "./src/agent-bridge";
import { ClaudeBridge } from "./src/claude-bridge";
import { loadConfig, type ChannelConfig } from "./src/config";
import { OutboundDeliveryRegistry } from "./src/delivery";
import { startDingTalkBot } from "./src/dingtalk";
import { HostToolServer, type McpToolDefinition } from "./src/mcp/host-tool-server";
import { ScopedFsGuard } from "./src/mcp/scoped-fs";
import { MemorySnapshotInjector } from "./src/memory/injector";
import { MemoryStore } from "./src/memory/store";
import { createMemoryTools, inferMemoryContext } from "./src/memory/tools";
import { resolvePersona } from "./src/persona";
import { PiBridge } from "./src/pi-bridge";
import { SafetyGuard } from "./src/safety";
import { Scheduler } from "./src/scheduler/scheduler";
import { ScheduleStore } from "./src/scheduler/store";
import { createScheduleTools } from "./src/scheduler/tools";
import type { DeliveryTarget } from "./src/scheduler/types";
import { SessionHistoryReader } from "./src/session-history";
import { StickerLibrary } from "./src/stickers";
import {
  createCodeReviewHandler,
  createCodeReviewTool,
  validateCodeReviewConfig,
  type CodeReviewToolTarget,
} from "./src/tasks/code-review";
import { createPromptTaskHandler } from "./src/tasks/prompt";

const config = await loadConfig();
const enabledChannels = config.channels.filter((c) => c.enabled);

if (enabledChannels.length === 0) {
  console.error("No enabled channels in config. Set enabled: true for at least one channel in config.json.");
  process.exit(1);
}

const defaultPersona = config.persona ? await resolvePersona(config.persona) : undefined;
if (defaultPersona) {
  console.log(`Loaded default persona "${defaultPersona.name}" (${defaultPersona.filePath})`);
}

const contextFiles: string[] = [];
for (const filePath of config.contextFiles ?? []) {
  const absPath = resolve(filePath);
  if (!(await Bun.file(absPath).exists())) {
    throw new Error(`Context file not found: ${absPath}`);
  }
  contextFiles.push(absPath);
}
if (contextFiles.length > 0) {
  console.log(`Loaded ${contextFiles.length} context file(s): ${contextFiles.join(", ")}`);
}

const safety = await SafetyGuard.create(config.safety);
if (safety.enabled) {
  console.log(`Safety guard enabled (guardrail=${safety.guardrailEnabled})`);
}

const stickers = new StickerLibrary();
const stickerPrompt = stickers.getPromptInstruction();
if (stickers.size > 0) {
  console.log(`Loaded ${stickers.size} sticker(s): ${stickers.names.join(", ")}`);
}

const joinPrompts = (...parts: Array<string | undefined>): string | undefined => {
  const valid = parts.filter((p): p is string => Boolean(p && p.trim()));
  return valid.length > 0 ? valid.join("\n\n") : undefined;
};

const stoppers: Array<() => void | Promise<void>> = [];

const deliveryRegistry = new OutboundDeliveryRegistry();
const scheduleStore = new ScheduleStore();
const scheduler = new Scheduler({
  store: scheduleStore,
  delivery: deliveryRegistry,
});
stoppers.push(() => scheduler.stop());
stoppers.push(() => scheduleStore.close());

const memoryStore = new MemoryStore();
stoppers.push(() => memoryStore.close());
const memoryInjector = new MemorySnapshotInjector({ store: memoryStore });
const memoryTools = createMemoryTools(memoryStore, () => undefined);
const scheduleTools = createScheduleTools({ store: scheduleStore, scheduler, safety });

if (config.admin?.enabled) {
  const historyReader = new SessionHistoryReader({
    piCwd: config.pi?.cwd || process.env.PI_CWD,
    piSessionDir: config.pi?.sessionDir || process.env.PI_SESSION_DIR,
    claudeCwd: config.claude?.cwd || process.env.CLAUDE_CWD,
  });
  const adminServer = new AdminServer({
    reader: historyReader,
    scheduler,
    scheduleStore,
    memoryStore,
    host: config.admin.host,
    port: config.admin.port,
    token: config.admin.token,
  });
  const { url } = adminServer.start();
  stoppers.push(() => adminServer.stop());
  console.log(`Admin server listening on ${url}${config.admin.token ? " (token auth enabled)" : ""}`);
}

const PI_TOOL_BOUNDARY_PROMPT = [
  "## 只读代码查阅工具说明",
  "你可以使用 `nota_fs` 提供的只读工具（`list_dir`、`find_files`、`grep_text`、`read_file`）按路径查阅项目代码。",
  "你没有终端/命令行工具，也无法修改文件或访问未授权的本地路径；如果工具拒绝访问或用户要求执行命令，请直接用自然语言礼貌拒绝，不要尝试调用不存在的工具。",
].join("\n");

const CLAUDE_TOOL_BOUNDARY_PROMPT = [
  "## 只读代码查阅工具说明",
  "你只能使用只读文件工具（`Read`、`Grep`、`Glob`）以及只读 `git` 命令（`git status`、`git log`、`git diff`、`git show`、`git branch`）查阅已授权目录中的项目代码与提交历史。",
  "如果工具拒绝访问，或任务超出只读查阅范围（如修改代码、运行脚本/测试、查线上数据或需要多步执行的复杂任务），请直接友好说明当前仅支持只读查阅、无法完成该任务，不要绕道尝试。",
].join("\n");

const CHAT_CONVENTIONS_PROMPT = [
  "## 对话交互约定",
  "无论是私聊还是群聊，默认直接切入回答或自然用「你」衔接，不要在回复开头刻意加称呼。",
  "群聊回复时平台会自动 `@` 提问者；消息中的 `[群成员 xxx]` 前缀仅用于区分发言人上下文，不要在回复中把名字念出来，也不要擅自加「×哥」「×姐」「×总」等称呼（仅在需要同时区分多个人的观点或任务时，才在句中自然提及）。",
].join("\n");

const HYBRID_MAIN_PROMPT = [
  "## 代码助手委派说明",
  "日常闲聊和常识问题直接按角色口吻回复，不要调用工具。",
  "当用户询问项目代码、数值公式、配置、协议或具体实现细节时，调用 `ask_code_assistant` 工具将任务提交给后台代码助手；该工具会立即返回「已受理」，你收到后直接用简短自然的角色口吻先回复用户正在查询中即可（不要编造代码结论）。",
  "如果用户补充了上下文、修正了问题，或重新询问，请直接重新调用 `ask_code_assistant`（系统会自动中断尚未完成的旧任务并用新条件重查，不要以“之前已经在查了”为由拒绝）。",
  "如果用户是在上一次代码查询结果的基础上追问或补充细节，调用 `ask_code_assistant` 时可传 `continue: true` 以续接上一次代码助手的上下文。",
  "如果用户明确要求停止、取消或先不查了，调用 `cancel_code_assistant` 中断当前后台查询。",
  "构造 `question` 时请只提炼与代码逻辑相关的技术条件，保持简短聚焦；后台代码助手仅支持只读文件查阅和只读 `git` 查询，无法修改代码或查询线上数据，不要传入线上账号、个人隐私，也不要自行发散附加用户未要求的额外细节。",
  "后台查完后系统会把结果交给你整理转述；当前助手仅支持只读查阅代码、配置与 git 记录，无法修改代码、执行脚本/命令、操作线上环境或承接复杂开发/运维任务。遇到这类超出能力范围的请求时，请直接用温和自然的角色口吻友好说明做不了（必要时可补充排查思路），不要勉强派给后台尝试。",
].join("\n");

const SCHEDULE_TOOLS_PROMPT = [
  "## 定时任务与代码审查工具说明",
  "当用户要求定时提醒或周期播报时，可使用 `schedule_create` / `schedule_list` / `schedule_update` / `schedule_delete` / `schedule_run` 管理当前会话的定时任务。",
  "创建定时任务时，`prompt` 必须自包含（运行时没有聊天历史）；创建成功后务必用自然语言向用户复述任务内容、执行时间与时区。",
  "修改或删除任务前先调用 `schedule_list` 确认任务 ID，不要猜测。",
  "当用户要求审查某个已配置仓库前一天、指定日期或指定范围的提交是否有严重问题时，优先调用 `run_code_review`（会先 fetch 远端分支并用严格事故拦截标准只读审查，查完直接推送结果）；不要用 `ask_code_assistant` 代替。",
].join("\n");

const MEMORY_TOOLS_PROMPT = [
  "## 长期记忆工具说明",
  "当你识别到值得长期保留的事实（如用户偏好、常用约定、长期负责的项目背景）时，可调用 `memory_save` 保存；不要保存一次性闲聊、临时状态或密码/密钥。",
  "当用户询问是否记得某事，或需要回顾历史背景时，调用 `memory_search` 检索可见记忆。",
  "当旧记忆过时或需要删除时，先调用 `memory_search` 确认 ID，再调用 `memory_forget` 撤销。`target: \"bot\"`（全局记忆）仅管理员/owner 可写。",
].join("\n");

const HYBRID_SUBTASK_PROMPT = [
  "## 角色定位",
  "你是一个客观、简洁的只读代码查阅助手，负责根据问题查阅授权目录中的项目代码、配置与协议，并直接返回准确的结论、公式、关键文件名与方法名。",
  "定位到直接回答问题的核心代码与判断分支后即可收束作答，不要为了穷举所有理论边缘情况而无限扩大搜索范围。",
  "使用 Grep/Glob 搜索时请尽量限定在具体目标项目目录或子目录下，避免对大范围父目录以及 `node_modules`、`.git` 等依赖或元数据目录做全量扫描。",
  "需要查询仓库提交历史、工作区状态或改动差异时，优先使用只读 `git` 命令（如 `git log`、`git status`、`git diff`、`git show`），不要手动翻查 `.git` 内部文件或遍历大量文件硬凑结论。",
  "不需要寒暄或扮演聊天角色；回答中不要包含本机盘符或完整本地绝对路径，只使用项目内相对路径。",
  "",
  CLAUDE_TOOL_BOUNDARY_PROMPT,
].join("\n");

const codeReviewTargets: CodeReviewToolTarget[] = [];
for (const s of config.schedules ?? []) {
  if (s.type !== "code_review") continue;
  try {
    codeReviewTargets.push({
      id: s.id,
      name: s.name,
      config: validateCodeReviewConfig(s.config),
      timeZone: s.schedule.type === "cron" ? s.schedule.timezone : undefined,
      timeoutMs: s.timeoutMs,
    });
  } catch (err) {
    console.warn(`[CodeReview] skipped invalid schedule "${s.id}":`, err);
  }
}

let agent: AgentBridge;
let codeReviewClaude: ClaudeBridge | undefined;
const codeReviewRepoPaths = codeReviewTargets.map((t) => t.config.repoPath);
if (config.agent === "pi" && config.taskAgent === "claude") {
  const allowedPaths = Array.from(new Set([...(config.allowedPaths ?? []), ...codeReviewRepoPaths]));
  const claude = new ClaudeBridge({
    bin: config.claude?.bin || process.env.CLAUDE_BIN,
    cwd: config.claude?.cwd || process.env.CLAUDE_CWD,
    model: config.claude?.model || process.env.CLAUDE_MODEL,
    contextFiles,
    allowedPaths,
    allowedTools: config.claude?.allowedTools,
    denyPatterns: config.claude?.denyPatterns,
    timeoutMs:
      config.claude?.timeoutMs ??
      (process.env.CLAUDE_TIMEOUT_MS ? Number(process.env.CLAUDE_TIMEOUT_MS) : undefined),
    maxTurns: config.claude?.maxTurns,
    safety,
    workspacePrompt: HYBRID_SUBTASK_PROMPT,
  });
  codeReviewClaude = claude;

  interface SessionTaskState {
    active?: {
      taskId: string;
      controller: AbortController;
    };
    lastTaskSessionId?: string;
  }

  const sessionTasks = new Map<string, SessionTaskState>();

  const cancelSessionTask = (sessionId: string): boolean => {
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

  const toolServer = new HostToolServer([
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
            description: "Clear, self-contained question (or follow-up details when continue=true) to investigate in the project codebase.",
          },
          continue: {
            type: "boolean",
            description: "If true, resume the previous completed code-assistant session for this chat instead of starting fresh.",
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

        const cancelledPrevious = cancelSessionTask(chatSessionId);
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

        // Run Claude in the background so pi's MCP call never hits the 60s tool timeout.
        void claude
          .ask(taskSessionId, question, { signal: controller.signal })
          .then(async (findings) => {
            if (state.active === activeEntry) {
              state.active = undefined;
            }
            if (controller.signal.aborted) {
              return;
            }
            state.lastTaskSessionId = taskSessionId;

            if (!turnCtx?.onProgress) {
              console.warn(`[TaskAgent] ${taskSessionId} finished, but no onProgress callback to deliver result.`);
              return;
            }
            const synthesisPrompt = [
              "[系统通知：后台代码助手已完成刚才的查询，请直接用你的角色口吻把以下结论简洁自然地转述给用户，不要暴露本机盘符或完整绝对路径，也不要再次调用 ask_code_assistant]",
              "",
              findings,
            ].join("\n");
            const synthTurnId = randomUUID();
            toolServer.registerTurn(synthTurnId, {
              turnId: synthTurnId,
              scope: "chat",
              sessionId: chatSessionId,
              systemPromptFile: turnCtx.systemPromptFile,
              memoryContext: turnCtx.memoryContext,
              deliveryTarget: turnCtx.deliveryTarget,
              actor: turnCtx.actor,
            });
            try {
              const finalReply = await piMain.ask(chatSessionId, synthesisPrompt, {
                systemPromptFile: turnCtx.systemPromptFile,
                turnId: synthTurnId,
              });
              await turnCtx.onProgress(finalReply);
            } finally {
              toolServer.unregisterTurn(synthTurnId);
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
        const cancelled = cancelSessionTask(chatSessionId);
        return cancelled
          ? "已中断当前正在运行的后台代码查询任务。请简短告知用户已停止。"
          : "当前没有正在运行的后台代码查询任务。";
      },
    },
    ...memoryTools,
    ...scheduleTools,
    ...(codeReviewTargets.length > 0
      ? [createCodeReviewTool({ agent: claude, targets: codeReviewTargets })]
      : []),
  ]);
  const mcpEndpoint = toolServer.start();
  stoppers.push(() => toolServer.stop());

  const piMain = new PiBridge({
    bin: config.pi?.bin || process.env.PI_BIN,
    cwd: config.pi?.cwd || process.env.PI_CWD,
    model: config.pi?.model || process.env.PI_MODEL,
    sessionDir: config.pi?.sessionDir || process.env.PI_SESSION_DIR,
    systemPromptFile: defaultPersona?.filePath,
    contextFiles,
    noTools: true,
    timeoutMs: config.pi?.timeoutMs ?? (process.env.PI_TIMEOUT_MS ? Number(process.env.PI_TIMEOUT_MS) : undefined),
    safety,
    mcpServer: mcpEndpoint,
    workspacePrompt: joinPrompts(CHAT_CONVENTIONS_PROMPT, HYBRID_MAIN_PROMPT, SCHEDULE_TOOLS_PROMPT, MEMORY_TOOLS_PROMPT, stickerPrompt),
  });

  scheduler.registerHandler(createPromptTaskHandler({ agent: piMain, toolServer, safety }));

  agent = memoryInjector.wrap({
    async ask(sessionId, prompt, options) {
      const trimmed = prompt.trim();
      if (trimmed === "/cancel" || trimmed === "/stop") {
        const cancelled = cancelSessionTask(sessionId);
        return cancelled ? "已中断当前后台查询任务。" : "当前没有正在运行的后台查询任务。";
      }
      if (trimmed === "/reset" || trimmed === "/new") {
        cancelSessionTask(sessionId);
        sessionTasks.delete(sessionId);
      }

      const turnId = options?.turnId ?? randomUUID();
      const memCtx = inferMemoryContext(sessionId, options?.actor);
      toolServer.registerTurn(turnId, {
        turnId,
        scope: "chat",
        sessionId,
        systemPromptFile: options?.systemPromptFile,
        onProgress: options?.onProgress,
        memoryContext: memCtx,
        deliveryTarget: options?.actor?.deliveryTarget,
        actor: options?.actor,
      });
      try {
        return await piMain.ask(sessionId, prompt, { ...options, turnId });
      } finally {
        toolServer.unregisterTurn(turnId);
      }
    },
  });
  console.log(`Using PiBridge (main) -> ClaudeBridge (taskAgent MCP tool at ${mcpEndpoint.url})`);
} else if (config.agent === "claude") {
  const allowedPaths = config.allowedPaths ?? [];
  const claudeMain = new ClaudeBridge({
    bin: config.claude?.bin || process.env.CLAUDE_BIN,
    cwd: config.claude?.cwd || process.env.CLAUDE_CWD,
    model: config.claude?.model || process.env.CLAUDE_MODEL,
    systemPromptFile: defaultPersona?.filePath,
    contextFiles,
    allowedPaths,
    allowedTools: config.claude?.allowedTools,
    denyPatterns: config.claude?.denyPatterns,
    timeoutMs:
      config.claude?.timeoutMs ??
      (process.env.CLAUDE_TIMEOUT_MS ? Number(process.env.CLAUDE_TIMEOUT_MS) : undefined),
    maxTurns: config.claude?.maxTurns,
    safety,
    workspacePrompt: joinPrompts(
      CHAT_CONVENTIONS_PROMPT,
      allowedPaths.length > 0 ? CLAUDE_TOOL_BOUNDARY_PROMPT : undefined
    ),
  });
  agent = claudeMain;
  codeReviewClaude = claudeMain;
  scheduler.registerHandler(createPromptTaskHandler({ agent: claudeMain, safety }));
  console.log(`Using ClaudeBridge (${allowedPaths.length} allowed path(s))`);
} else {
  if (!codeReviewClaude && codeReviewRepoPaths.length > 0) {
    codeReviewClaude = new ClaudeBridge({
      bin: config.claude?.bin || process.env.CLAUDE_BIN,
      cwd: config.claude?.cwd || process.env.CLAUDE_CWD,
      model: config.claude?.model || process.env.CLAUDE_MODEL,
      contextFiles,
      allowedPaths: Array.from(new Set([...(config.allowedPaths ?? []), ...codeReviewRepoPaths])),
      allowedTools: config.claude?.allowedTools,
      denyPatterns: config.claude?.denyPatterns,
      timeoutMs:
        config.claude?.timeoutMs ??
        (process.env.CLAUDE_TIMEOUT_MS ? Number(process.env.CLAUDE_TIMEOUT_MS) : undefined),
      maxTurns: config.claude?.maxTurns,
      safety,
      workspacePrompt: HYBRID_SUBTASK_PROMPT,
    });
  }
  const tools: McpToolDefinition[] = [
    ...memoryTools,
    ...scheduleTools,
    ...(codeReviewClaude && codeReviewTargets.length > 0
      ? [createCodeReviewTool({ agent: codeReviewClaude, targets: codeReviewTargets })]
      : []),
  ];
  let workspacePrompt: string | undefined;
  if (config.allowedPaths && config.allowedPaths.length > 0) {
    const fsGuard = new ScopedFsGuard(config.allowedPaths);
    tools.push(...fsGuard.createTools());
    workspacePrompt = PI_TOOL_BOUNDARY_PROMPT;
  }
  const toolServer = new HostToolServer(tools);
  const mcpEndpoint = toolServer.start();
  stoppers.push(() => toolServer.stop());
  console.log(`Host MCP started at ${mcpEndpoint.url} (${tools.length} tool(s))`);

  const piMain = new PiBridge({
    bin: config.pi?.bin || process.env.PI_BIN,
    cwd: config.pi?.cwd || process.env.PI_CWD,
    model: config.pi?.model || process.env.PI_MODEL,
    sessionDir: config.pi?.sessionDir || process.env.PI_SESSION_DIR,
    systemPromptFile: defaultPersona?.filePath,
    contextFiles,
    noTools: config.pi?.noTools ?? true,
    tools: config.pi?.tools,
    timeoutMs: config.pi?.timeoutMs ?? (process.env.PI_TIMEOUT_MS ? Number(process.env.PI_TIMEOUT_MS) : undefined),
    safety,
    mcpServer: mcpEndpoint,
    workspacePrompt: joinPrompts(CHAT_CONVENTIONS_PROMPT, workspacePrompt, SCHEDULE_TOOLS_PROMPT, MEMORY_TOOLS_PROMPT, stickerPrompt),
  });
  scheduler.registerHandler(createPromptTaskHandler({ agent: piMain, toolServer, safety }));
  agent = memoryInjector.wrap({
    async ask(sessionId, prompt, options) {
      const turnId = options?.turnId ?? randomUUID();
      const memCtx = inferMemoryContext(sessionId, options?.actor);
      toolServer.registerTurn(turnId, {
        turnId,
        scope: "chat",
        sessionId,
        systemPromptFile: options?.systemPromptFile,
        onProgress: options?.onProgress,
        memoryContext: memCtx,
        deliveryTarget: options?.actor?.deliveryTarget,
        actor: options?.actor,
      });
      try {
        return await piMain.ask(sessionId, prompt, { ...options, turnId });
      } finally {
        toolServer.unregisterTurn(turnId);
      }
    },
  });
  console.log("Using PiBridge");
}

async function startQQChannel(
  channel: ChannelConfig,
  label: string,
  systemPromptFile?: string
): Promise<{ stop: () => void | Promise<void>; sendProactive: (target: Extract<DeliveryTarget, { channel: "qq" }>, content: string) => Promise<void> }> {
  const bot = new QQBot({
    appId: channel.id,
    appSecret: channel.secret,
    logger: console,
  });

  bot.on("message", async (_ctx, msg) => {
    if (msg.replyTarget.scope !== "c2c") {
      return;
    }

    const content = msg.content.trim();
    if (!content) {
      return;
    }

    const sessionId = `qq-c2c-${msg.author.id}`;
    console.log(`[${label}] ${msg.author.id}: ${content}`);

    try {
      const reply = await agent.ask(sessionId, content, {
        systemPromptFile,
        onProgress: async (text) => {
          await bot.sendText(msg.replyTarget, text);
        },
        actor: {
          channel: "qq",
          isGroup: false,
          userId: msg.author.id,
          isOwner: Boolean(config.owners?.qq?.includes(msg.author.id)),
          deliveryTarget: {
            channel: "qq",
            channelKey: label,
            isGroup: false,
            targetId: msg.author.id,
            systemPromptFile,
          },
        },
      });
      await bot.sendText(msg.replyTarget, reply);
    } catch (err) {
      console.error(`[${label}] agent bridge error for ${msg.author.id}:`, err);
      await bot.sendText(msg.replyTarget, "抱歉，处理消息时出错了，请稍后再试。");
    }
  });

  await bot.start();
  console.log(`[${label}] QQ channel started (C2C -> agent bridge).`);
  return {
    stop: () => bot.stop(),
    sendProactive: async (target, content) => {
      await bot.sendText({ scope: "c2c", targetId: target.targetId }, content);
    },
  };
}

for (const [idx, channel] of enabledChannels.entries()) {
  const label = channel.name ?? `${channel.type}#${idx + 1}`;
  const channelPersona = channel.persona ? await resolvePersona(channel.persona) : undefined;
  const systemPromptFile = channelPersona?.filePath ?? defaultPersona?.filePath;

  if (channelPersona) {
    console.log(`[${label}] Loaded persona "${channelPersona.name}" (${channelPersona.filePath})`);
  }

  if (channel.type === "qq") {
    const qq = await startQQChannel(channel, label, systemPromptFile);
    deliveryRegistry.register("qq", label, {
      send: (target, content) =>
        qq.sendProactive(target as Extract<DeliveryTarget, { channel: "qq" }>, content),
    });
    stoppers.push(qq.stop);
  } else if (channel.type === "dingtalk") {
    const dingtalk = await startDingTalkBot({
      clientId: channel.id,
      clientSecret: channel.secret,
      channelKey: label,
      agent,
      systemPromptFile,
      stickers,
      ownerIds: config.owners?.dingtalk,
    });
    deliveryRegistry.register("dingtalk", label, {
      send: (target, content) =>
        dingtalk.sendProactive(
          target as Extract<DeliveryTarget, { channel: "dingtalk" }>,
          content
        ),
    });
    stoppers.push(() => dingtalk.stop());
  }
}

if (codeReviewClaude) {
  scheduler.registerHandler(createCodeReviewHandler({ agent: codeReviewClaude }));
}

if (config.schedules && config.schedules.length > 0) {
  scheduleStore.syncConfigJobs(config.schedules);
  console.log(`Synced ${config.schedules.length} config schedule(s).`);
}
scheduler.start();
console.log("Scheduler started.");

const shutdown = async () => {
  console.log("Shutting down channels...");
  await Promise.allSettled(stoppers.map((stop) => stop()));
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
