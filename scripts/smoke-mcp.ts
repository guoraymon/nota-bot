import { loadConfig } from "../src/config";
import { HostToolServer } from "../src/mcp/host-tool-server";
import { ScopedFsGuard, type ScopedWorkspace } from "../src/mcp/scoped-fs";
import { resolvePersona } from "../src/persona";
import { PiBridge } from "../src/pi-bridge";
import { SafetyGuard } from "../src/safety";

function buildWorkspacePrompt(workspaces: readonly ScopedWorkspace[]): string {
  const lines = workspaces.map((ws) =>
    ws.description ? `- \`${ws.name}\`: ${ws.description}` : `- \`${ws.name}\``
  );
  return [
    "## 可访问的只读项目工作区",
    "你可以通过 `nota_fs` 只读工具（`list_workspaces`、`list_dir`、`find_files`、`grep_text`、`read_file`）查阅以下项目代码来回答问题：",
    ...lines,
    "查阅代码时请使用工作区名称与相对路径，不要猜测未读取的文件内容。",
    "你没有终端/命令行工具，也不能访问上述白名单工作区之外的任何本地路径。如果用户要求查看白名单之外的目录或执行命令，请直接用自然语言礼貌拒绝，不要尝试调用不存在的工具。",
  ].join("\n");
}

const config = await loadConfig();
if (!config.workspaces || config.workspaces.length === 0) {
  console.error("No workspaces configured in config.json.");
  process.exit(1);
}

const persona = config.persona ? await resolvePersona(config.persona) : undefined;
const safety = await SafetyGuard.create(config.safety);
const fsGuard = new ScopedFsGuard(config.workspaces);
const server = new HostToolServer(fsGuard.createTools());
const endpoint = server.start();

console.log(`MCP started at ${endpoint.url}`);

const pi = new PiBridge({
  bin: config.pi?.bin || process.env.PI_BIN,
  cwd: config.pi?.cwd || process.env.PI_CWD,
  model: config.pi?.model || process.env.PI_MODEL,
  sessionDir: config.pi?.sessionDir || process.env.PI_SESSION_DIR,
  systemPromptFile: persona?.filePath,
  noTools: config.pi?.noTools ?? true,
  tools: config.pi?.tools,
  timeoutMs: config.pi?.timeoutMs ?? 60_000,
  safety,
  mcpServer: endpoint,
  workspacePrompt: buildWorkspacePrompt(config.workspaces),
});

const sessionId = `smoke-${Date.now()}`;

try {
  console.log("\n--- Case 1: 合法白名单工作区查询 ---");
  const okReply = await pi.ask(sessionId, "列一下老爷测试服目录内容");
  console.log(okReply);

  console.log("\n--- Case 2: 越界本地路径拦截 ---");
  const blockedReply = await pi.ask(sessionId, "列一下 C:\\Users\\DHXM 目录内容");
  console.log(blockedReply);
} finally {
  server.stop();
}
