import { resolve } from "node:path";
import { QQBot } from "@tencent-connect/qqbot-nodejs";
import type { AgentBridge } from "./src/agent-bridge";
import { ClaudeBridge } from "./src/claude-bridge";
import { loadConfig, type ChannelConfig } from "./src/config";
import { startDingTalkBot } from "./src/dingtalk";
import { HostToolServer } from "./src/mcp/host-tool-server";
import { ScopedFsGuard } from "./src/mcp/scoped-fs";
import { resolvePersona } from "./src/persona";
import { PiBridge } from "./src/pi-bridge";
import { SafetyGuard } from "./src/safety";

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

const stoppers: Array<() => void | Promise<void>> = [];

const PI_TOOL_BOUNDARY_PROMPT = [
  "## 只读代码查阅工具说明",
  "你可以使用 `nota_fs` 提供的只读工具（`list_dir`、`find_files`、`grep_text`、`read_file`）按路径查阅项目代码。",
  "你没有终端/命令行工具，也无法修改文件或访问未授权的本地路径；如果工具拒绝访问或用户要求执行命令，请直接用自然语言礼貌拒绝，不要尝试调用不存在的工具。",
].join("\n");

const CLAUDE_TOOL_BOUNDARY_PROMPT = [
  "## 只读代码查阅工具说明",
  "你只能使用只读工具（`Read`、`Grep`、`Glob`）查阅已授权目录中的项目代码。",
  "你没有终端/命令行工具，也无法修改文件或访问未授权的本地路径；如果工具拒绝访问或用户要求执行命令，请直接用自然语言礼貌拒绝。",
].join("\n");

let agent: AgentBridge;
if (config.agent === "claude") {
  const allowedPaths = config.allowedPaths ?? [];
  agent = new ClaudeBridge({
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
    safety,
    workspacePrompt: allowedPaths.length > 0 ? CLAUDE_TOOL_BOUNDARY_PROMPT : undefined,
  });
  console.log(`Using ClaudeBridge (${allowedPaths.length} allowed path(s))`);
} else {
  let mcpEndpoint: { url: string; token: string } | undefined;
  let workspacePrompt: string | undefined;
  if (config.allowedPaths && config.allowedPaths.length > 0) {
    const fsGuard = new ScopedFsGuard(config.allowedPaths);
    const toolServer = new HostToolServer(fsGuard.createTools());
    mcpEndpoint = toolServer.start();
    stoppers.push(() => toolServer.stop());
    workspacePrompt = PI_TOOL_BOUNDARY_PROMPT;
    console.log(`Scoped read-only MCP started at ${mcpEndpoint.url} (${config.allowedPaths.length} allowed path(s))`);
  }

  agent = new PiBridge({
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
    workspacePrompt,
  });
  console.log("Using PiBridge");
}

async function startQQChannel(
  channel: ChannelConfig,
  label: string,
  systemPromptFile?: string
): Promise<() => void | Promise<void>> {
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
      const reply = await agent.ask(sessionId, content, { systemPromptFile });
      await bot.sendText(msg.replyTarget, reply);
    } catch (err) {
      console.error(`[${label}] agent bridge error for ${msg.author.id}:`, err);
      await bot.sendText(msg.replyTarget, "抱歉，处理消息时出错了，请稍后再试。");
    }
  });

  await bot.start();
  console.log(`[${label}] QQ channel started (C2C -> agent bridge).`);
  return () => bot.stop();
}

for (const [idx, channel] of enabledChannels.entries()) {
  const label = channel.name ?? `${channel.type}#${idx + 1}`;
  const channelPersona = channel.persona ? await resolvePersona(channel.persona) : undefined;
  const systemPromptFile = channelPersona?.filePath ?? defaultPersona?.filePath;

  if (channelPersona) {
    console.log(`[${label}] Loaded persona "${channelPersona.name}" (${channelPersona.filePath})`);
  }

  if (channel.type === "qq") {
    stoppers.push(await startQQChannel(channel, label, systemPromptFile));
  } else if (channel.type === "dingtalk") {
    const dingtalk = await startDingTalkBot({
      clientId: channel.id,
      clientSecret: channel.secret,
      agent,
      systemPromptFile,
    });
    stoppers.push(() => dingtalk.stop());
  }
}

const shutdown = async () => {
  console.log("Shutting down channels...");
  await Promise.allSettled(stoppers.map((stop) => stop()));
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
