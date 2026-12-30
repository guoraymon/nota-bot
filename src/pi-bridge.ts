import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { killProcessTree, TaskAbortedError, type AgentAskOptions, type AgentBridge } from "./agent-bridge";
import { formatClockTime, parseStoryboardInfo, type StoryboardInfo } from "./image-normalize";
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
const MCP_TURN_ENV_VAR = "NOTA_MCP_TURN_ID";
const VISION_CACHE_MAX_ENTRIES = 500;

const DEFAULT_VISION_PROMPT = [
  "请客观、简洁地描述图片中的关键内容。",
  "如果是截图、报错、聊天记录、表格或界面，请准确提取其中可见的关键文字、数字、按钮/选项名称、红圈/箭头等标注位置与异常信息。",
  "只陈述画面中直接可见的事实，不要臆测看不清的内容，不要替界面元素做主观业务定性或脑补因果结论，也不要寒暄。",
].join("\n");

const VISION_PROMPT_HASH = createHash("sha256")
  .update(DEFAULT_VISION_PROMPT)
  .digest("hex")
  .slice(0, 12);

function describeStoryboardLabel(info: StoryboardInfo): string {
  if (info.kind === "video") {
    const start = formatClockTime(info.startSec ?? 0);
    const end = formatClockTime(info.endSec ?? 0);
    return `视频分镜图（时间段 ${start}–${end}，${info.cols}列×${info.rows}行，共 ${info.frames} 帧）`;
  }
  return `${info.cols}列×${info.rows}行，共 ${info.frames} 帧`;
}

function buildVisionPrompt(images: string[]): { prompt: string; promptHash: string } {
  const storyboards = images
    .map((imgPath, idx) => ({ idx, info: parseStoryboardInfo(imgPath) }))
    .filter((entry): entry is { idx: number; info: NonNullable<typeof entry.info> } => Boolean(entry.info));

  if (storyboards.length === 0) {
    return { prompt: DEFAULT_VISION_PROMPT, promptHash: VISION_PROMPT_HASH };
  }

  let extra: string;
  if (images.length === 1) {
    const { info } = storyboards[0]!;
    if (info.kind === "video") {
      const start = formatClockTime(info.startSec ?? 0);
      const end = formatClockTime(info.endSec ?? 0);
      extra = `注意：这是一张由短视频按时间均匀抽帧拼成的分镜图（时间段 ${start}–${end}，${info.cols}列×${info.rows}行，共 ${info.frames} 帧，按从左到右、从上到下为时间顺序）。请按时间顺序概括画面中的操作步骤、场景变化、动作过程以及各阶段出现的文字、弹窗或界面状态变化。`;
    } else {
      extra = `注意：这是一张由动图按时间均匀抽帧拼成的分镜图（${info.cols}列×${info.rows}行，共 ${info.frames} 帧，按从左到右、从上到下为时间顺序）。请重点描述画面随时间的发展过程、动作/表情变化以及文字或界面的前后变化。`;
    }
  } else {
    const hasVideo = storyboards.some(({ info }) => info.kind === "video");
    const lines = storyboards.map(
      ({ idx, info }) => `- 第 ${idx + 1} 张：${describeStoryboardLabel(info)}`
    );
    if (hasVideo) {
      const hasStatic = storyboards.length < images.length;
      extra = [
        `注意：以下图片为按时间均匀抽帧拼成的分镜图（每张均按从左到右、从上到下为时间顺序）${hasStatic ? "，其余为静态图片" : ""}：`,
        ...lines,
        "描述分镜图时请按时间顺序概括操作步骤、场景/动作变化以及文字、弹窗或界面状态的前后变化。",
      ].join("\n");
    } else {
      extra = [
        "注意：以下图片为动图按时间均匀抽帧拼成的分镜图（每张均按从左到右、从上到下为时间顺序），其余为静态图片：",
        ...lines,
        "描述分镜图时请重点说明画面随时间的发展过程、动作/表情变化以及文字或界面的前后变化。",
      ].join("\n");
    }
  }

  const prompt = `${DEFAULT_VISION_PROMPT}\n${extra}`;
  const promptHash = createHash("sha256").update(prompt).digest("hex").slice(0, 12);
  return { prompt, promptHash };
}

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
  private readonly visionCache = new Map<string, string>();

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
    this.loadVisionCache();
  }

  private get sessionEpochsPath(): string {
    return join(this.cwd, ".pi", "sessions.json");
  }

  private get visionCachePath(): string {
    return join(this.cwd, ".pi", "vision-cache.json");
  }

  private loadVisionCache(): void {
    const filePath = this.visionCachePath;
    if (!existsSync(filePath)) return;
    try {
      const data = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, string>;
      for (const [k, v] of Object.entries(data)) {
        if (typeof v === "string" && v.trim()) {
          this.visionCache.set(k, v);
        }
      }
    } catch {
      // ignore corrupted cache file
    }
  }

  private saveVisionCache(): void {
    const piDir = join(this.cwd, ".pi");
    mkdirSync(piDir, { recursive: true });
    while (this.visionCache.size > VISION_CACHE_MAX_ENTRIES) {
      const oldestKey = this.visionCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.visionCache.delete(oldestKey);
    }
    writeFileSync(
      this.visionCachePath,
      JSON.stringify(Object.fromEntries(this.visionCache), null, 2) + "\n",
      "utf8"
    );
  }

  private hashImages(images: string[], promptHash: string): string {
    const fileHashes = images
      .map((imgPath) => createHash("sha256").update(readFileSync(imgPath)).digest("hex"))
      .join(",");
    return `v1:${promptHash}:${fileHashes}`;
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
            "X-Nota-Turn": `\${${MCP_TURN_ENV_VAR}}`,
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
    if (options.bare) {
      if (options.signal?.aborted) {
        return Promise.reject(new TaskAbortedError());
      }
      return this.run(sessionId, prompt, options);
    }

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

    if (options.signal?.aborted) {
      return Promise.reject(new TaskAbortedError());
    }

    if (options.ephemeral) {
      return this.run(sessionId, prompt, options);
    }

    const epoch = this.sessionEpochs.get(sessionId);
    const effectiveSessionId = epoch ? `${sessionId}-${epoch}` : sessionId;

    const prev = this.queues.get(sessionId) ?? Promise.resolve();
    const task = prev
      .catch(() => undefined)
      .then(() => this.run(effectiveSessionId, prompt, options));

    this.queues.set(sessionId, task);
    task
      .finally(() => {
        if (this.queues.get(sessionId) === task) {
          this.queues.delete(sessionId);
        }
      })
      .catch(() => undefined);

    return task;
  }

  async describeImages(
    images: string[],
    options?: AbortSignal | { signal?: AbortSignal; prompt?: string }
  ): Promise<string> {
    const signal = options instanceof AbortSignal ? options : options?.signal;
    const customPrompt =
      options && !(options instanceof AbortSignal) ? options.prompt?.trim() : undefined;

    if (signal?.aborted) {
      throw new TaskAbortedError();
    }

    const { prompt: visionPrompt, promptHash } = customPrompt
      ? {
          prompt: customPrompt,
          promptHash: createHash("sha256").update(customPrompt).digest("hex").slice(0, 12),
        }
      : buildVisionPrompt(images);
    const cacheKey = this.hashImages(images, promptHash);
    const cached = this.visionCache.get(cacheKey);
    if (cached) {
      // Refresh insertion order for LRU eviction.
      this.visionCache.delete(cacheKey);
      this.visionCache.set(cacheKey, cached);
      console.log(`[PiBridge] vision cache hit (${cacheKey.slice(0, 12)})`);
      return cached;
    }

    const args = ["-p", "--no-session", "--no-tools", "--no-mcp"];
    if (this.model) {
      args.push("--model", this.model);
    }
    args.push("--");
    for (const imgPath of images) {
      args.push(`@${imgPath}`);
    }

    const proc = Bun.spawn([this.bin, ...args], {
      cwd: this.cwd,
      env: process.env,
      stdin: new TextEncoder().encode(visionPrompt),
      stdout: "pipe",
      stderr: "pipe",
    });

    let timedOut = false;
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      killProcessTree(proc);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(proc);
    }, this.timeoutMs);

    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);

      if (aborted || signal?.aborted) {
        throw new TaskAbortedError();
      }
      if (timedOut) {
        throw new Error(`pi vision timed out after ${this.timeoutMs}ms`);
      }
      if (exitCode !== 0) {
        const detail = stderr.trim() || stdout.trim() || `exit code ${exitCode}`;
        throw new Error(`pi vision failed (${exitCode}): ${detail}`);
      }

      const summary = stdout.trim();
      if (!summary) {
        throw new Error("pi vision returned empty summary");
      }
      this.visionCache.set(cacheKey, summary);
      this.saveVisionCache();
      return summary;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      clearTimeout(timer);
    }
  }

  private async run(sessionId: string, prompt: string, options: PiAskOptions): Promise<string> {
    if (options.signal?.aborted) {
      throw new TaskAbortedError();
    }

    let effectivePrompt = prompt;
    if (options.images && options.images.length > 0) {
      const summary = await this.describeImages(options.images, options.signal);
      if (options.signal?.aborted) {
        throw new TaskAbortedError();
      }
      effectivePrompt = [
        `[用户发送了 ${options.images.length} 张图片，识图摘要如下]`,
        summary,
        "",
        "[用户消息]",
        prompt,
      ].join("\n");
    }

    const args = options.bare
      ? ["-p", "--no-session", "--no-tools", "--no-mcp"]
      : options.ephemeral
        ? ["-p", "--no-session"]
        : ["-p", "--session-id", sessionId];
    if (this.model) {
      args.push("--model", this.model);
    }
    if (!options.bare) {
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
    }
    const env =
      !options.bare && this.mcpServer
        ? {
            ...process.env,
            [MCP_TOKEN_ENV_VAR]: this.mcpServer.token,
            [MCP_TURN_ENV_VAR]: options.turnId ?? "",
          }
        : process.env;

    const proc = Bun.spawn([this.bin, ...args], {
      cwd: this.cwd,
      env,
      stdin: new TextEncoder().encode(effectivePrompt),
      stdout: "pipe",
      stderr: "pipe",
    });

    let timedOut = false;
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      killProcessTree(proc);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(proc);
    }, this.timeoutMs);

    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);

      if (aborted || options.signal?.aborted) {
        throw new TaskAbortedError();
      }

      if (timedOut) {
        throw new Error(`pi CLI timed out after ${this.timeoutMs}ms`);
      }

      if (exitCode !== 0) {
        const detail = stderr.trim() || stdout.trim() || `exit code ${exitCode}`;
        throw new Error(`pi CLI failed (${exitCode}): ${detail}`);
      }

      const reply = stdout.trim() || "(空回复)";
      if (options.bare) {
        return reply;
      }
      if (/<\s*[|｜]\s*[|｜]?\s*DSML/i.test(reply)) {
        console.warn(`[PiBridge] suppressed leaked tool markup for ${sessionId}`);
        return "出于安全与权限限制，目前只开放了代码只读权限，不能直接修改文件或执行命令；不过我可以帮你查代码、定位原因并整理好修复方案，需要的话直接告诉我具体问题就好。";
      }
      const outbound = this.safety?.checkOutbound(reply);
      if (outbound && !outbound.allowed) {
        console.warn(`[Safety] blocked outbound for ${sessionId}: ${outbound.reason}`);
        return outbound.replyText ?? "这个话题不太方便聊。";
      }
      return reply;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      clearTimeout(timer);
    }
  }
}
