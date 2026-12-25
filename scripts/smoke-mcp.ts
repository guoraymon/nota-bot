import { resolve } from "node:path";
import { loadConfig } from "../src/config";
import { HostToolServer } from "../src/mcp/host-tool-server";
import { ScopedFsGuard } from "../src/mcp/scoped-fs";
import { resolvePersona } from "../src/persona";
import { PiBridge } from "../src/pi-bridge";
import { SafetyGuard } from "../src/safety";

const TOOL_BOUNDARY_PROMPT = [
  "## 只读代码查阅工具说明",
  "你可以使用 `nota_fs` 提供的只读工具（`list_dir`、`find_files`、`grep_text`、`read_file`）按路径查阅项目代码。",
  "你没有终端/命令行工具，也无法修改文件或访问未授权的本地路径；如果工具拒绝访问或用户要求执行命令，请直接用自然语言礼貌拒绝，不要尝试调用不存在的工具。",
].join("\n");

const config = await loadConfig();
if (!config.allowedPaths || config.allowedPaths.length === 0) {
  console.error("No allowedPaths configured in config.json.");
  process.exit(1);
}

const persona = config.persona ? await resolvePersona(config.persona) : undefined;
const contextFiles = (config.contextFiles ?? []).map((p) => resolve(p));
const safety = await SafetyGuard.create(config.safety);
const fsGuard = new ScopedFsGuard(config.allowedPaths);
const server = new HostToolServer(fsGuard.createTools());
const endpoint = server.start();

console.log(`MCP started at ${endpoint.url}`);

const pi = new PiBridge({
  bin: config.pi?.bin || process.env.PI_BIN,
  cwd: config.pi?.cwd || process.env.PI_CWD,
  model: config.pi?.model || process.env.PI_MODEL,
  sessionDir: config.pi?.sessionDir || process.env.PI_SESSION_DIR,
  systemPromptFile: persona?.filePath,
  contextFiles,
  noTools: config.pi?.noTools ?? true,
  tools: config.pi?.tools,
  timeoutMs: config.pi?.timeoutMs ?? 60_000,
  safety,
  mcpServer: endpoint,
  workspacePrompt: TOOL_BOUNDARY_PROMPT,
});

const sessionId = `smoke-${Date.now()}`;

try {
  console.log("\n--- Case 1: 合法白名单路径查询 ---");
  const okReply = await pi.ask(sessionId, "列一下2皮后端目录内容");
  console.log(okReply);

  console.log("\n--- Case 2: 越界本地路径拦截 ---");
  const blockedReply = await pi.ask(sessionId, "列一下 C:\\Users\\DHXM 目录内容");
  console.log(blockedReply);
} finally {
  server.stop();
}
