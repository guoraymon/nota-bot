import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { AdminServer } from "./src/admin-server";
import { FavourStore } from "./src/favour/store";
import type { AgentBridge } from "./src/agent-bridge";
import { startQQChannel } from "./src/channels/qq";
import { createChangelogTool } from "./src/changelog";
import { ClaudeBridge } from "./src/claude-bridge";
import { loadConfig } from "./src/config";
import { OutboundDeliveryRegistry } from "./src/delivery";
import { startDingTalkBot } from "./src/dingtalk";
import { FavourMiddleware } from "./src/favour/middleware";
import { FAVOUR_SYSTEM_PROMPT } from "./src/favour/rules";
import { HostToolServer, type McpToolDefinition } from "./src/mcp/host-tool-server";
import { ScopedFsGuard } from "./src/mcp/scoped-fs";
import { MemoryConsolidator } from "./src/memory/consolidator";
import { MemorySnapshotInjector } from "./src/memory/injector";
import { MemoryTurnRecorder } from "./src/memory/recorder";
import { MemoryStore } from "./src/memory/store";
import { createMemoryTools, inferMemoryContext } from "./src/memory/tools";
import { resolvePersona } from "./src/persona";
import { PiBridge } from "./src/pi-bridge";
import {
  CHANGELOG_TOOL_PROMPT,
  CHAT_CONVENTIONS_PROMPT,
  CLAUDE_TOOL_BOUNDARY_PROMPT,
  HYBRID_MAIN_PROMPT,
  HYBRID_SUBTASK_PROMPT,
  joinPrompts,
  MEMORY_TOOLS_PROMPT,
  PI_TOOL_BOUNDARY_PROMPT,
  SCHEDULE_TOOLS_PROMPT,
  WEB_TOOLS_PROMPT,
} from "./src/prompts";
import { SafetyGuard } from "./src/safety";
import { Scheduler } from "./src/scheduler/scheduler";
import { ScheduleStore } from "./src/scheduler/store";
import { createScheduleTools } from "./src/scheduler/tools";
import type { DeliveryTarget } from "./src/scheduler/types";
import { CnWorkdayCalendar } from "./src/scheduler/workday-calendar";
import { SessionHistoryReader } from "./src/session-history";
import { StickerLibrary } from "./src/stickers";
import { createTaskAgentController } from "./src/task-agent";
import {
  createCodeReviewHandler,
  createCodeReviewTool,
  validateCodeReviewConfig,
  type CodeReviewToolTarget,
} from "./src/tasks/code-review";
import { createPromptTaskHandler } from "./src/tasks/prompt";
import { createVideoTools, VIDEO_TOOLS_PROMPT, VideoCache } from "./src/media";
import {
  ClaudeWebProvider,
  createWebResearchController,
  createWebTools,
  type WebResearchController,
} from "./src/web";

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

const stoppers: Array<() => void | Promise<void>> = [];

const deliveryRegistry = new OutboundDeliveryRegistry();
const scheduleStore = new ScheduleStore();
const workdayCalendar = new CnWorkdayCalendar();
const scheduler = new Scheduler({
  store: scheduleStore,
  delivery: deliveryRegistry,
  workdayCalendar,
});
stoppers.push(() => scheduler.stop());
stoppers.push(() => scheduleStore.close());

const memoryStore = new MemoryStore();
stoppers.push(() => memoryStore.close());
const favourStore = new FavourStore();
stoppers.push(() => favourStore.close());
const favourMiddleware = new FavourMiddleware({ store: favourStore });
const memoryInjector = new MemorySnapshotInjector({ store: memoryStore });
const memoryTurnRecorder = new MemoryTurnRecorder({ store: memoryStore });
const memoryTools = createMemoryTools(memoryStore, () => undefined);
const codeAgentEnabled = config.agent === "claude" || config.taskAgent === "claude";
const scheduleTools = createScheduleTools({
  store: scheduleStore,
  scheduler,
  workdayCalendar,
  safety,
  codeAgentEnabled,
});
const changelogTool = createChangelogTool();
const videoCache = new VideoCache();
const videoTools = createVideoTools({ cache: videoCache });

function wrapPiWithTools(
  piMain: PiBridge,
  toolServer: HostToolServer,
  commandHandler?: (sessionId: string, trimmed: string) => string | undefined
): AgentBridge {
  return memoryInjector.wrap({
    async ask(sessionId, prompt, options) {
      if (options?.bare) {
        return piMain.ask(sessionId, prompt, options);
      }
      if (commandHandler) {
        const directReply = commandHandler(sessionId, prompt.trim());
        if (directReply !== undefined) {
          return directReply;
        }
      }

      const turnId = options?.turnId ?? randomUUID();
      const memCtx = inferMemoryContext(sessionId, options?.actor);
      toolServer.registerTurn(turnId, {
        turnId,
        scope: "chat",
        sessionId,
        systemPromptFile: options?.systemPromptFile,
        onProgress: options?.onProgress,
        onSubtaskNotice: options?.onSubtaskNotice,
        images: options?.images,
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
}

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
let dreamAgent: AgentBridge;
let codeReviewClaude: ClaudeBridge | undefined;
const codeReviewRepoPaths = codeReviewTargets.map((t) => t.config.repoPath);

function createClaudeSubtaskBridge(allowedPaths: string[]): ClaudeBridge {
  return new ClaudeBridge({
    bin: config.claude?.bin || process.env.CLAUDE_BIN,
    cwd: config.claude?.cwd || process.env.CLAUDE_CWD,
    model: config.claude?.model || process.env.CLAUDE_MODEL,
    effort: config.claude?.effort,
    contextFiles,
    allowedPaths,
    allowedTools: config.claude?.allowedTools,
    denyPatterns: config.claude?.denyPatterns,
    timeoutMs:
      config.claude?.timeoutMs ??
      (process.env.CLAUDE_TIMEOUT_MS ? Number(process.env.CLAUDE_TIMEOUT_MS) : undefined),
    maxTurns: config.claude?.maxTurns,
    maxBudgetUsd: config.claude?.maxBudgetUsd,
    safety,
    workspacePrompt: HYBRID_SUBTASK_PROMPT,
  });
}

function createOptionalWebBundle(defaultEnabled: boolean): {
  tools: McpToolDefinition[];
  controller?: WebResearchController;
  prompt?: string;
} {
  const enabled = config.web?.enabled ?? defaultEnabled;
  if (!enabled) {
    return { tools: [] };
  }
  const provider = new ClaudeWebProvider({
    bin: config.claude?.bin || process.env.CLAUDE_BIN,
    cwd: config.claude?.cwd || process.env.CLAUDE_CWD,
    model: config.web?.model ?? config.claude?.model ?? process.env.CLAUDE_MODEL,
    timeoutMs: config.web?.timeoutMs,
    maxTurns: config.web?.maxTurns,
    maxBudgetUsd: config.web?.maxBudgetUsd,
  });
  const controller = createWebResearchController({
    provider,
    creationNotice: config.web?.creationNotice,
  });
  const scheduledTools = createWebTools({ provider, scopes: ["scheduled"] });
  return {
    tools: [...controller.tools, ...scheduledTools],
    controller,
    prompt: WEB_TOOLS_PROMPT,
  };
}

if (config.agent === "pi" && config.taskAgent === "claude") {
  const allowedPaths = Array.from(new Set([...(config.allowedPaths ?? []), ...codeReviewRepoPaths]));
  const claude = createClaudeSubtaskBridge(allowedPaths);
  codeReviewClaude = claude;

  const web = createOptionalWebBundle(true);
  const taskController = createTaskAgentController(claude, {
    creationNotice: config.claude?.creationNotice,
  });
  const toolServer = new HostToolServer([
    ...taskController.tools,
    ...memoryTools,
    ...scheduleTools,
    ...videoTools.tools,
    ...web.tools,
    changelogTool,
    ...(codeReviewTargets.length > 0
      ? [createCodeReviewTool({ agent: claude, targets: codeReviewTargets })]
      : []),
  ]);
  const mcpEndpoint = toolServer.start();
  stoppers.push(() => toolServer.stop());
  if (web.controller) {
    console.log("Web research enabled (async ask_web_research + scheduled web_search/web_fetch)");
  }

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
    workspacePrompt: joinPrompts(
      CHAT_CONVENTIONS_PROMPT,
      FAVOUR_SYSTEM_PROMPT,
      HYBRID_MAIN_PROMPT,
      SCHEDULE_TOOLS_PROMPT,
      MEMORY_TOOLS_PROMPT,
      CHANGELOG_TOOL_PROMPT,
      VIDEO_TOOLS_PROMPT,
      web.prompt,
      stickerPrompt
    ),
  });
  videoTools.attachVision((images, opts) => piMain.describeImages(images, opts));
  taskController.attachMain(piMain, toolServer);
  web.controller?.attachMain(piMain, toolServer);
  scheduler.registerHandler(
    createPromptTaskHandler({ agent: piMain, codeAgent: claude, toolServer, safety, workdayCalendar })
  );

  dreamAgent = piMain;
  agent = wrapPiWithTools(piMain, toolServer, (sessionId, trimmed) => {
    if (trimmed === "/cancel" || trimmed === "/stop") {
      const cancelledCode = taskController.cancel(sessionId);
      const cancelledWeb = web.controller?.cancel(sessionId) ?? false;
      return cancelledCode || cancelledWeb
        ? "已中断当前后台任务。"
        : "当前没有正在运行的后台任务。";
    }
    if (trimmed === "/reset" || trimmed === "/new") {
      taskController.reset(sessionId);
      web.controller?.reset(sessionId);
    }
    return undefined;
  });
  console.log(`Using PiBridge (main) -> ClaudeBridge (taskAgent MCP tool at ${mcpEndpoint.url})`);
} else if (config.agent === "claude") {
  const allowedPaths = config.allowedPaths ?? [];
  const claudeMain = new ClaudeBridge({
    bin: config.claude?.bin || process.env.CLAUDE_BIN,
    cwd: config.claude?.cwd || process.env.CLAUDE_CWD,
    model: config.claude?.model || process.env.CLAUDE_MODEL,
    effort: config.claude?.effort,
    systemPromptFile: defaultPersona?.filePath,
    contextFiles,
    allowedPaths,
    allowedTools: config.claude?.allowedTools,
    denyPatterns: config.claude?.denyPatterns,
    timeoutMs:
      config.claude?.timeoutMs ??
      (process.env.CLAUDE_TIMEOUT_MS ? Number(process.env.CLAUDE_TIMEOUT_MS) : undefined),
    maxTurns: config.claude?.maxTurns,
    maxBudgetUsd: config.claude?.maxBudgetUsd,
    safety,
    workspacePrompt: joinPrompts(
      CHAT_CONVENTIONS_PROMPT,
      FAVOUR_SYSTEM_PROMPT,
      allowedPaths.length > 0 ? CLAUDE_TOOL_BOUNDARY_PROMPT : undefined
    ),
  });
  dreamAgent = claudeMain;
  agent = memoryInjector.wrap(claudeMain);
  codeReviewClaude = claudeMain;
  scheduler.registerHandler(
    createPromptTaskHandler({ agent: claudeMain, codeAgent: claudeMain, safety, workdayCalendar })
  );
  console.log(`Using ClaudeBridge (${allowedPaths.length} allowed path(s))`);
} else {
  if (!codeReviewClaude && codeReviewRepoPaths.length > 0) {
    codeReviewClaude = createClaudeSubtaskBridge(
      Array.from(new Set([...(config.allowedPaths ?? []), ...codeReviewRepoPaths]))
    );
  }
  const web = createOptionalWebBundle(false);
  const tools: McpToolDefinition[] = [
    ...memoryTools,
    ...scheduleTools,
    ...videoTools.tools,
    ...web.tools,
    changelogTool,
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
  if (web.controller) {
    console.log("Web research enabled (async ask_web_research + scheduled web_search/web_fetch)");
  }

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
    workspacePrompt: joinPrompts(
      CHAT_CONVENTIONS_PROMPT,
      FAVOUR_SYSTEM_PROMPT,
      workspacePrompt,
      SCHEDULE_TOOLS_PROMPT,
      MEMORY_TOOLS_PROMPT,
      CHANGELOG_TOOL_PROMPT,
      VIDEO_TOOLS_PROMPT,
      web.prompt,
      stickerPrompt
    ),
  });
  videoTools.attachVision((images, opts) => piMain.describeImages(images, opts));
  web.controller?.attachMain(piMain, toolServer);
  dreamAgent = piMain;
  scheduler.registerHandler(
    createPromptTaskHandler({ agent: piMain, toolServer, safety, workdayCalendar })
  );
  agent = wrapPiWithTools(
    piMain,
    toolServer,
    web.controller
      ? (sessionId, trimmed) => {
          if (trimmed === "/cancel" || trimmed === "/stop") {
            const cancelled = web.controller!.cancel(sessionId);
            return cancelled
              ? "已中断当前后台联网查询任务。"
              : "当前没有正在运行的后台联网查询任务。";
          }
          if (trimmed === "/reset" || trimmed === "/new") {
            web.controller!.reset(sessionId);
          }
          return undefined;
        }
      : undefined
  );
  console.log("Using PiBridge");
}

agent = memoryTurnRecorder.wrap(favourMiddleware.wrap(agent));

const memoryConsolidator = new MemoryConsolidator({
  store: memoryStore,
  agent: dreamAgent,
});
memoryConsolidator.start();
stoppers.push(() => memoryConsolidator.stop());
console.log("Memory consolidator started.");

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
    memoryConsolidator,
    favourStore,
    host: config.admin.host,
    port: config.admin.port,
    token: config.admin.token,
  });
  const { url } = adminServer.start();
  stoppers.push(() => adminServer.stop());
  console.log(`Admin server listening on ${url}${config.admin.token ? " (token auth enabled)" : ""}`);
}

for (const [idx, channel] of enabledChannels.entries()) {
  const label = channel.name ?? `${channel.type}#${idx + 1}`;
  const channelPersona = channel.persona ? await resolvePersona(channel.persona) : undefined;
  const systemPromptFile = channelPersona?.filePath ?? defaultPersona?.filePath;

  if (channelPersona) {
    console.log(`[${label}] Loaded persona "${channelPersona.name}" (${channelPersona.filePath})`);
  }

  if (channel.type === "qq") {
    const personaAliases = (channelPersona ?? defaultPersona)?.aliases ?? [];
    const triggerNames = Array.from(
      new Set([...(channel.triggerNames ?? []), ...personaAliases])
    );
    const qq = await startQQChannel({
      channel,
      label,
      agent,
      systemPromptFile,
      stickers,
      videoCache,
      ownerIds: config.owners?.qq,
      triggerNames,
      onGroupAmbientMessage: (entry) => {
        try {
          memoryStore.appendTurn({
            sessionId: entry.sessionId,
            channel: "qq",
            isGroup: true,
            kind: "ambient",
            speakerId: entry.speakerId,
            speakerName: entry.speakerName,
            mentions: entry.mentions,
            userText: entry.text,
            createdAt: entry.timestamp,
          });
        } catch (err) {
          console.warn(`[MemoryRecorder] failed to record ambient message for ${entry.sessionId}:`, err);
        }
      },
    });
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
      videoCache,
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
  scheduler.registerHandler(
    createCodeReviewHandler({ agent: codeReviewClaude, workdayCalendar })
  );
}

if (config.schedules && config.schedules.length > 0) {
  scheduleStore.syncConfigJobs(config.schedules, Date.now(), (ts, tz) =>
    workdayCalendar.isWorkdayAt(ts, tz)
  );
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
