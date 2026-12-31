import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import {
  killProcessTree,
  TaskAbortedError,
  TaskExecutionError,
  type AgentAskOptions,
  type AgentBridge,
  type AgentRunMetrics,
} from "./agent-bridge";
import { formatStoryboardImageItem } from "./media/prompts";
import type { SafetyGuard } from "./safety";

export type ClaudeEffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export interface ClaudeBridgeOptions {
  bin?: string;
  cwd?: string;
  model?: string;
  effort?: ClaudeEffortLevel;
  systemPromptFile?: string;
  contextFiles?: string[];
  allowedPaths?: string[];
  allowedTools?: string[];
  denyPatterns?: string[];
  timeoutMs?: number;
  maxTurns?: number;
  maxBudgetUsd?: number;
  safety?: SafetyGuard;
  workspacePrompt?: string;
}

export function resolveClaudeSandboxCwd(workspaceCwd: string): string {
  return join(resolve(workspaceCwd), ".claude", "sandbox");
}

interface SessionEntry {
  uuid: string;
  initialized: boolean;
  cwd?: string;
}

const DEFAULT_ALLOWED_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  "Bash(git fetch:*)",
  "Bash(git status:*)",
  "Bash(git log:*)",
  "Bash(git diff:*)",
  "Bash(git show:*)",
  "Bash(git branch:*)",
  "Bash(git -C * fetch*)",
  "Bash(git -C * status*)",
  "Bash(git -C * log*)",
  "Bash(git -C * diff*)",
  "Bash(git -C * show*)",
  "Bash(git -C * branch*)",
] as const;

const DEFAULT_DENY_PATH_PATTERNS = [
  ".env",
  ".env.*",
  "**/.env",
  "**/.env.*",
  "config.json",
  "**/config.json",
  ".pi/**",
  ".claude/**",
  "personas/**",
  "filters/**",
  ".memory/**",
  ".schedule/**",
  ".qq/**",
  "logs/**",
] as const;

const DEFAULT_DENY_TOOLS = [
  "Bash",
  "Edit",
  "Write",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
] as const;

const MAX_TURNS_ERROR_RE = /reached max turns|max_turns_reached|error_max_turns/i;
const MAX_TURNS_STDOUT_RE = /^Error:\s*Reached max turns\b/i;
const MAX_BUDGET_ERROR_RE = /error_max_budget_usd|max_budget|budget.*exceeded|exceeded.*budget/i;

export interface ParsedClaudeJsonResult {
  result?: string;
  subtype?: string;
  isError?: boolean;
  numTurns?: number;
  costUsd?: number;
  errors?: string[];
}

function asClaudeResultObject(value: unknown): ParsedClaudeJsonResult | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  const looksLikeResult =
    obj.type === "result" ||
    typeof obj.subtype === "string" ||
    typeof obj.result === "string" ||
    typeof obj.is_error === "boolean";
  if (!looksLikeResult) return undefined;
  return {
    result: typeof obj.result === "string" ? obj.result : undefined,
    subtype: typeof obj.subtype === "string" ? obj.subtype : undefined,
    isError: typeof obj.is_error === "boolean" ? obj.is_error : undefined,
    numTurns: typeof obj.num_turns === "number" ? obj.num_turns : undefined,
    costUsd: typeof obj.total_cost_usd === "number" ? obj.total_cost_usd : undefined,
    errors: Array.isArray(obj.errors)
      ? obj.errors.filter((e): e is string => typeof e === "string")
      : undefined,
  };
}

export function parseClaudeJsonOutput(rawStdout: string): ParsedClaudeJsonResult | undefined {
  const trimmed = rawStdout.trim();
  if (!trimmed) return undefined;
  try {
    const direct = asClaudeResultObject(JSON.parse(trimmed));
    if (direct) return direct;
  } catch {
    // fall through to line-by-line scan
  }
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed = asClaudeResultObject(JSON.parse(line));
      if (parsed) return parsed;
    } catch {
      // keep scanning
    }
  }
  return undefined;
}

export function deriveBuiltinTools(allowedTools: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of allowedTools) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("mcp__")) {
      continue;
    }
    const parenIdx = trimmed.indexOf("(");
    const base = (parenIdx >= 0 ? trimmed.slice(0, parenIdx) : trimmed).trim();
    if (!base || seen.has(base)) {
      continue;
    }
    seen.add(base);
    result.push(base);
  }
  return result;
}

export function deriveDenyTools(allowedTools: readonly string[]): string[] {
  const allowedBases = new Set(deriveBuiltinTools(allowedTools));
  return DEFAULT_DENY_TOOLS.filter((tool) => !allowedBases.has(tool));
}

export class ClaudeBridge implements AgentBridge {
  private readonly bin: string;
  private readonly cwd: string;
  private readonly model?: string;
  private readonly effort: ClaudeEffortLevel;
  private readonly defaultPersonaFile?: string;
  private readonly contextFiles: readonly string[];
  private readonly allowedPaths: readonly string[];
  private readonly allowedTools: readonly string[];
  private readonly denyPatterns: readonly string[];
  private readonly timeoutMs?: number;
  private readonly maxTurns?: number;
  private readonly maxBudgetUsd?: number;
  private readonly safety?: SafetyGuard;
  private readonly workspacePrompt?: string;
  private readonly localSettingsPath: string;
  private readonly defaultSystemPromptPath?: string;
  private readonly mergedPromptCache = new Map<string, string>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly sessions = new Map<string, SessionEntry>();

  constructor(options: ClaudeBridgeOptions = {}) {
    this.bin = options.bin ?? Bun.which("claude") ?? "claude";
    this.cwd = resolve(options.cwd ?? process.cwd());
    this.model = options.model;
    this.effort = options.effort ?? "medium";
    this.defaultPersonaFile = options.systemPromptFile;
    this.contextFiles = options.contextFiles ?? [];
    this.allowedPaths = (options.allowedPaths ?? []).map((p) => resolve(p));
    this.allowedTools = options.allowedTools ?? [...DEFAULT_ALLOWED_TOOLS];
    this.denyPatterns = options.denyPatterns ?? [];
    this.timeoutMs = options.timeoutMs === undefined ? 600_000 : options.timeoutMs > 0 ? options.timeoutMs : undefined;
    this.maxTurns = options.maxTurns === undefined ? 60 : options.maxTurns > 0 ? options.maxTurns : undefined;
    this.maxBudgetUsd =
      options.maxBudgetUsd !== undefined && options.maxBudgetUsd > 0
        ? options.maxBudgetUsd
        : undefined;
    this.safety = options.safety;
    this.workspacePrompt = options.workspacePrompt;

    mkdirSync(this.sandboxDir, { recursive: true });
    this.localSettingsPath = this.writeLocalSettings();
    this.defaultSystemPromptPath = this.writeMergedSystemPrompt(this.defaultPersonaFile);
    this.loadSessions();
  }

  private get claudeDir(): string {
    return join(this.cwd, ".claude");
  }

  private get sandboxDir(): string {
    return resolveClaudeSandboxCwd(this.cwd);
  }

  private get sessionsPath(): string {
    return join(this.claudeDir, "sessions.json");
  }

  private loadSessions(): void {
    const filePath = this.sessionsPath;
    if (!existsSync(filePath)) {
      return;
    }
    try {
      const data = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, SessionEntry>;
      for (const [k, v] of Object.entries(data)) {
        if (v && typeof v.uuid === "string" && typeof v.initialized === "boolean") {
          this.sessions.set(
            k,
            typeof v.cwd === "string"
              ? { uuid: v.uuid, initialized: v.initialized, cwd: v.cwd }
              : { uuid: v.uuid, initialized: v.initialized }
          );
        }
      }
    } catch {
      // ignore corrupted file
    }
  }

  private saveSessions(): void {
    mkdirSync(this.claudeDir, { recursive: true });
    writeFileSync(
      this.sessionsPath,
      JSON.stringify(Object.fromEntries(this.sessions), null, 2) + "\n",
      "utf8"
    );
  }

  private writeLocalSettings(): string {
    mkdirSync(this.claudeDir, { recursive: true });
    const pathPatterns = [...DEFAULT_DENY_PATH_PATTERNS, ...this.denyPatterns];
    const readToolRules = pathPatterns.flatMap((pattern) => [
      `Read(${pattern})`,
      `Grep(${pattern})`,
      `Glob(${pattern})`,
    ]);
    const denyTools = deriveDenyTools(this.allowedTools);
    const settings = {
      permissions: {
        deny: [...denyTools, ...readToolRules],
      },
    };
    const serialized = JSON.stringify(settings, null, 2) + "\n";
    const hash = createHash("sha256").update(serialized).digest("hex").slice(0, 12);
    const outPath = join(this.claudeDir, `settings-${hash}.json`);
    if (!existsSync(outPath) || readFileSync(outPath, "utf8") !== serialized) {
      writeFileSync(outPath, serialized, "utf8");
    }
    return outPath;
  }

  private writeMergedSystemPrompt(personaFile: string | undefined): string | undefined {
    const sections: string[] = [];

    if (personaFile) {
      sections.push(readFileSync(personaFile, "utf8").trim());
    }
    for (const ctxFile of this.contextFiles) {
      sections.push(readFileSync(ctxFile, "utf8").trim());
    }
    if (this.workspacePrompt) {
      sections.push(this.workspacePrompt.trim());
    }
    if (this.safety?.guardrailPrompt) {
      sections.push(this.safety.guardrailPrompt.trim());
    }

    const nonEmpty = sections.filter((s) => s.length > 0);
    if (nonEmpty.length === 0) {
      return undefined;
    }

    const content = nonEmpty.join("\n\n---\n\n") + "\n";
    const hash = createHash("sha256").update(content).digest("hex").slice(0, 12);
    mkdirSync(this.claudeDir, { recursive: true });
    const outPath = join(this.claudeDir, `system-prompt-${hash}.md`);
    if (!existsSync(outPath) || readFileSync(outPath, "utf8") !== content) {
      writeFileSync(outPath, content, "utf8");
    }
    return outPath;
  }

  private resolveSystemPromptFile(overridePersonaFile?: string): string | undefined {
    if (!overridePersonaFile || overridePersonaFile === this.defaultPersonaFile) {
      return this.defaultSystemPromptPath;
    }
    const cached = this.mergedPromptCache.get(overridePersonaFile);
    if (cached) {
      return cached;
    }
    const outPath = this.writeMergedSystemPrompt(overridePersonaFile);
    if (outPath) {
      this.mergedPromptCache.set(overridePersonaFile, outPath);
    }
    return outPath;
  }

  /**
   * Send a prompt to `claude --print` bound to a per-user session ID.
   * Requests for the same sessionId are serialized to avoid session races.
   */
  ask(sessionId: string, prompt: string, options: AgentAskOptions = {}): Promise<string> {
    if (options.bare) {
      if (options.signal?.aborted) {
        return Promise.reject(new TaskAbortedError());
      }
      return this.run(sessionId, prompt, options);
    }

    const trimmed = prompt.trim();
    if (trimmed === "/reset" || trimmed === "/new") {
      this.sessions.set(sessionId, { uuid: randomUUID(), initialized: false });
      this.saveSessions();
      console.log(`[ClaudeBridge] reset session for ${sessionId}`);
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

    const prev = this.queues.get(sessionId) ?? Promise.resolve();
    const task = prev
      .catch(() => undefined)
      .then(() => this.run(sessionId, prompt, options));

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

  private async run(sessionId: string, prompt: string, options: AgentAskOptions): Promise<string> {
    if (options.signal?.aborted) {
      throw new TaskAbortedError();
    }

    const usingSandboxCwd = !options.cwd;
    const effectiveCwd = options.cwd ? resolve(options.cwd) : this.sandboxDir;
    if (usingSandboxCwd) {
      mkdirSync(this.sandboxDir, { recursive: true });
    }

    let entry: SessionEntry;
    if (options.ephemeral || options.bare) {
      entry = { uuid: randomUUID(), initialized: false, cwd: effectiveCwd };
    } else {
      const existing = this.sessions.get(sessionId);
      if (existing && (!existing.initialized || existing.cwd === effectiveCwd)) {
        entry = existing;
      } else {
        entry = { uuid: randomUUID(), initialized: false, cwd: effectiveCwd };
        this.sessions.set(sessionId, entry);
        this.saveSessions();
      }
    }

    const args = [
      "--print",
      "--output-format",
      "json",
      "--disable-slash-commands",
      "--strict-mcp-config",
      "--setting-sources",
      "user",
    ];
    if (entry.initialized) {
      args.push("--resume", entry.uuid);
    } else {
      args.push("--session-id", entry.uuid);
    }

    if (this.model) {
      args.push("--model", this.model);
    }

    if (options.bare) {
      args.push("--max-turns", "1");
    } else {
      args.push("--effort", this.effort);
      if (this.maxTurns) {
        args.push("--max-turns", String(this.maxTurns));
      }
      if (this.maxBudgetUsd) {
        args.push("--max-budget-usd", String(this.maxBudgetUsd));
      }
    }

    if (!options.bare) {
      const promptFile = this.resolveSystemPromptFile(options.systemPromptFile);
      if (promptFile) {
        args.push("--system-prompt-file", promptFile);
      }

      const effectiveTools = options.allowedTools ?? this.allowedTools;
      if (effectiveTools.length > 0) {
        args.push("--allowedTools", effectiveTools.join(","));
      }
      const builtinTools = deriveBuiltinTools(effectiveTools);
      args.push("--tools", builtinTools.join(","));

      const allowsBash = effectiveTools.some(
        (tool) => tool === "Bash" || tool.startsWith("Bash(")
      );
      const denyTools = deriveDenyTools(effectiveTools);
      if (!allowsBash && denyTools.length > 0) {
        args.push("--disallowedTools", denyTools.join(","));
      }
    } else {
      args.push(
        "--tools",
        "",
        "--disallowedTools",
        [...DEFAULT_DENY_TOOLS, "Read", "Grep", "Glob", "WebFetch", "WebSearch"].join(",")
      );
    }

    args.push("--settings", this.localSettingsPath);

    const images = (options.images ?? []).map((p) => resolve(p));
    if (!options.bare) {
      const extraDirs = new Set(options.cwd ? [] : this.allowedPaths);
      for (const imgPath of images) {
        extraDirs.add(dirname(imgPath));
      }
      for (const dir of extraDirs) {
        args.push("--add-dir", dir);
      }
    }

    const effectivePrompt =
      images.length > 0
        ? `[用户附带了以下图片，优先依据问题描述中的文字线索排查；仅当文字线索不足、需要核对界面细节/报错原文/关键数值时再使用 Read 工具查看原图（若包含无关表情包请忽略）：\n${images
            .map((p) => formatStoryboardImageItem(p))
            .join("\n")}\n]\n\n${prompt}`
        : prompt;

    const existingCeilings = process.env.GIT_CEILING_DIRECTORIES;
    const spawnEnv = usingSandboxCwd
      ? {
          ...process.env,
          GIT_CEILING_DIRECTORIES: [this.claudeDir, this.cwd, existingCeilings]
            .filter((part): part is string => Boolean(part))
            .join(delimiter),
        }
      : process.env;

    const proc = Bun.spawn([this.bin, ...args], {
      cwd: effectiveCwd,
      env: spawnEnv,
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

    const timer = this.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killProcessTree(proc);
        }, this.timeoutMs)
      : undefined;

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
        throw new TaskExecutionError("timeout", `claude CLI timed out after ${this.timeoutMs}ms`);
      }

      const trimmedStdout = stdout.trim();
      const parsed = parseClaudeJsonOutput(trimmedStdout);
      const metrics: AgentRunMetrics | undefined =
        parsed &&
        (parsed.numTurns !== undefined ||
          parsed.costUsd !== undefined ||
          parsed.subtype !== undefined)
          ? {
              numTurns: parsed.numTurns,
              costUsd: parsed.costUsd,
              subtype: parsed.subtype,
            }
          : undefined;
      if (metrics) {
        options.onRunMetrics?.(metrics);
      }

      if (parsed?.subtype === "error_max_turns") {
        const detail =
          parsed.errors?.join("; ") || parsed.result?.trim() || "Reached max turns";
        throw new TaskExecutionError(
          "max_turns",
          `claude CLI reached max turns: ${detail}`,
          exitCode,
          metrics
        );
      }

      if (parsed?.subtype === "error_max_budget_usd") {
        const detail =
          parsed.errors?.join("; ") || parsed.result?.trim() || "Reached max budget";
        throw new TaskExecutionError(
          "max_budget",
          `claude CLI reached max budget: ${detail}`,
          exitCode,
          metrics
        );
      }

      if (exitCode !== 0 || parsed?.isError) {
        const parts = [
          parsed?.errors?.join("; "),
          parsed?.result?.trim(),
          parsed ? undefined : trimmedStdout,
          stderr.trim(),
        ].filter(Boolean);
        const detail = parts.join("\n") || `exit code ${exitCode}`;
        const kind = MAX_TURNS_ERROR_RE.test(detail)
          ? "max_turns"
          : MAX_BUDGET_ERROR_RE.test(detail)
            ? "max_budget"
            : "cli_error";
        throw new TaskExecutionError(
          kind,
          `claude CLI failed (${exitCode}): ${detail}`,
          exitCode,
          metrics
        );
      }

      if (!parsed && MAX_TURNS_STDOUT_RE.test(trimmedStdout)) {
        throw new TaskExecutionError("max_turns", `claude CLI reached max turns: ${trimmedStdout}`, 0);
      }

      if (!options.ephemeral && !options.bare && !entry.initialized) {
        entry.initialized = true;
        entry.cwd = effectiveCwd;
        this.saveSessions();
      }

      const reply = (parsed ? (parsed.result ?? "").trim() : trimmedStdout) || "(空回复)";
      if (options.bare) {
        return reply;
      }
      const outbound = this.safety?.checkOutbound(reply);
      if (outbound && !outbound.allowed) {
        console.warn(`[Safety] blocked outbound for ${sessionId}: ${outbound.reason}`);
        return outbound.replyText ?? "这个话题不太方便聊。";
      }
      return reply;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      if (timer) {
        clearTimeout(timer);
      }
    }
  }
}
