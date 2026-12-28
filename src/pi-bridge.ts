import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentAskOptions, AgentBridge } from "./agent-bridge";
import type { SafetyGuard } from "./safety";

export interface PiMcpServerConfig {
  url: string;
  token: string;
  serverName?: string;
}

export interface PiBridgeOptions {
  bin?: string;
  cwd?: string;
  model?: string;
  sessionDir?: string;
  systemPromptFile?: string;
  contextFiles?: string[];
  noTools?: boolean;
  tools?: string[];
  timeoutMs?: number;
  safety?: SafetyGuard;
  mcpServer?: PiMcpServerConfig;
  workspacePrompt?: string;
}

export type PiAskOptions = AgentAskOptions;

const MCP_TOKEN_ENV_VAR = "NOTA_MCP_TOKEN";

export class PiBridge implements AgentBridge {
  private readonly bin: string;
  private readonly cwd: string;
  private readonly model?: string;
  private readonly sessionDir?: string;
  private readonly systemPromptFile?: string;
  private readonly contextFiles: readonly string[];
  private readonly noTools: boolean;
  private readonly tools?: string[];
  private readonly timeoutMs: number;
  private readonly safety?: SafetyGuard;
  private readonly mcpServer?: PiMcpServerConfig;
  private readonly workspacePromptFile?: string;
  private readonly guardrailPromptFile?: string;
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly sessionEpochs = new Map<string, number>();

  constructor(options: PiBridgeOptions = {}) {
    this.bin = options.bin ?? Bun.which("pi") ?? "pi";
    this.cwd = options.cwd ?? process.cwd();
    this.model = options.model;
    this.sessionDir = options.sessionDir;
    this.systemPromptFile = options.systemPromptFile;
    this.contextFiles = options.contextFiles ?? [];
    this.noTools = options.noTools ?? true;
    this.tools = options.tools;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.safety = options.safety;
    this.mcpServer = options.mcpServer;

    if (this.mcpServer) {
      this.writeLocalMcpConfig(this.mcpServer);
    }
    if (options.workspacePrompt) {
      this.workspacePromptFile = this.writePromptFile("workspace-prompt.md", options.workspacePrompt);
    }
    if (this.safety?.guardrailPrompt) {
      this.guardrailPromptFile = this.writePromptFile("guardrail-prompt.md", this.safety.guardrailPrompt);
    }
    this.loadSessionEpochs();
  }

  private get sessionEpochsPath(): string {
    return join(this.cwd, ".pi", "sessions.json");
  }

  private loadSessionEpochs(): void {
    const filePath = this.sessionEpochsPath;
    if (!existsSync(filePath)) {
      return;
    }
    try {
      const data = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, number>;
      for (const [k, v] of Object.entries(data)) {
        if (typeof v === "number") {
          this.sessionEpochs.set(k, v);
        }
      }
    } catch {
      // ignore corrupted file
    }
  }

  private saveSessionEpochs(): void {
    const piDir = join(this.cwd, ".pi");
    mkdirSync(piDir, { recursive: true });
    writeFileSync(
      this.sessionEpochsPath,
      JSON.stringify(Object.fromEntries(this.sessionEpochs), null, 2) + "\n",
      "utf8"
    );
  }

  private writePromptFile(filename: string, content: string): string {
    const piDir = join(this.cwd, ".pi");
    mkdirSync(piDir, { recursive: true });
    const filePath = join(piDir, filename);
    writeFileSync(filePath, content + "\n", "utf8");
    return filePath;
  }

  private writeLocalMcpConfig(mcp: PiMcpServerConfig): void {
    const serverName = mcp.serverName ?? "nota_fs";
    const piDir = join(this.cwd, ".pi");
    mkdirSync(piDir, { recursive: true });
    const config = {
      mcpServers: {
        [serverName]: {
          url: mcp.url,
          headers: {
            Authorization: `Bearer \${${MCP_TOKEN_ENV_VAR}}`,
          },
          exposure: "direct",
        },
      },
    };
    writeFileSync(join(piDir, "mcp.json"), JSON.stringify(config, null, 2) + "\n", "utf8");
  }

  /**
   * Send a prompt to `pi -p` bound to a per-user session ID.
   * Requests for the same sessionId are serialized to avoid session file races.
   */
  ask(sessionId: string, prompt: string, options: PiAskOptions = {}): Promise<string> {
    const trimmed = prompt.trim();
    if (trimmed === "/reset" || trimmed === "/new") {
      this.sessionEpochs.set(sessionId, Date.now());
      this.saveSessionEpochs();
      console.log(`[PiBridge] reset session for ${sessionId}`);
      return Promise.resolve("已开启新对话，之前的上下文已清空。");
    }

    const inbound = this.safety?.checkInbound(prompt);
    if (inbound && !inbound.allowed) {
      console.warn(`[Safety] blocked inbound for ${sessionId}: ${inbound.reason}`);
      return Promise.resolve(inbound.replyText ?? "这个话题不太方便聊。");
    }

    const epoch = this.sessionEpochs.get(sessionId);
    const effectiveSessionId = epoch ? `${sessionId}-${epoch}` : sessionId;

    const prev = this.queues.get(sessionId) ?? Promise.resolve();
    const task = prev
      .catch(() => undefined)
      .then(() => this.run(effectiveSessionId, prompt, options));

    this.queues.set(sessionId, task);
    task.finally(() => {
      if (this.queues.get(sessionId) === task) {
        this.queues.delete(sessionId);
      }
    });

    return task;
  }

  private async run(sessionId: string, prompt: string, options: PiAskOptions): Promise<string> {
    const args = ["-p", "--session-id", sessionId];
    if (this.model) {
      args.push("--model", this.model);
    }
    if (this.sessionDir) {
      args.push("--session-dir", this.sessionDir);
    }
    const promptFile = options.systemPromptFile ?? this.systemPromptFile;
    if (promptFile) {
      args.push("--append-system-prompt", promptFile);
    }
    for (const ctxFile of this.contextFiles) {
      args.push("--append-system-prompt", ctxFile);
    }
    if (this.workspacePromptFile) {
      args.push("--append-system-prompt", this.workspacePromptFile);
    }
    if (this.guardrailPromptFile) {
      args.push("--append-system-prompt", this.guardrailPromptFile);
    }

    if (this.mcpServer) {
      const serverName = this.mcpServer.serverName ?? "nota_fs";
      // Disable all built-in tools; only allow the scoped read-only MCP server.
      args.push("--no-builtin-tools", "--approve", "--tools", `mcp__${serverName}__*`);
    } else if (this.tools && this.tools.length > 0) {
      args.push("--tools", this.tools.join(","));
    } else if (this.noTools) {
      args.push("--no-tools", "--no-mcp");
    }
    if (options.images && options.images.length > 0) {
      args.push("--");
      for (const imgPath of options.images) {
        args.push(`@${imgPath}`);
      }
    }

    const env = this.mcpServer
      ? { ...process.env, [MCP_TOKEN_ENV_VAR]: this.mcpServer.token }
      : process.env;

    const proc = Bun.spawn([this.bin, ...args], {
      cwd: this.cwd,
      env,
      stdin: new TextEncoder().encode(prompt),
      stdout: "pipe",
      stderr: "pipe",
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, this.timeoutMs);

    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);

      if (timedOut) {
        throw new Error(`pi CLI timed out after ${this.timeoutMs}ms`);
      }

      if (exitCode !== 0) {
        const detail = stderr.trim() || stdout.trim() || `exit code ${exitCode}`;
        throw new Error(`pi CLI failed (${exitCode}): ${detail}`);
      }

      const reply = stdout.trim() || "(空回复)";
      if (/<\s*[|｜]\s*[|｜]?\s*DSML/i.test(reply)) {
        console.warn(`[PiBridge] suppressed leaked tool markup for ${sessionId}`);
        return "目前只能查看已授权的项目代码目录，无法访问其他本地路径或执行命令。";
      }
      const outbound = this.safety?.checkOutbound(reply);
      if (outbound && !outbound.allowed) {
        console.warn(`[Safety] blocked outbound for ${sessionId}: ${outbound.reason}`);
        return outbound.replyText ?? "这个话题不太方便聊。";
      }
      return reply;
    } finally {
      clearTimeout(timer);
    }
  }
}
