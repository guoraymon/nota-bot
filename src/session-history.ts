import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { resolveClaudeSandboxCwd } from "./claude-bridge";

export type HistorySource = "pi" | "claude";
export type HistoryChannel = "qq" | "dingtalk" | "task" | "other";

export interface ToolCallSummary {
  name: string;
  inputPreview?: string;
}

export interface MessageUsage {
  /** Total input context tokens for this turn (input + cacheRead + cacheWrite). */
  contextTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  /** Cache read ratio (0..1) relative to contextTokens. */
  cacheHitRate?: number;
}

export interface HistoryMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  toolCalls?: ToolCallSummary[];
  usage?: MessageUsage;
  timestamp: string;
}

export interface SessionSummary {
  source: HistorySource;
  /** Unique identifier within the source (Pi filename stem or Claude session UUID). */
  id: string;
  /** Logical session ID (e.g. dingtalk-c2c-xxx, qq-c2c-xxx, code-assistant-xxx). */
  sessionId: string;
  channel: HistoryChannel;
  model?: string;
  messageCount: number;
  lastContextTokens?: number;
  lastCacheHitRate?: number;
  preview: string;
  createdAt: string;
  updatedAt: string;
}

export interface SessionDetail extends SessionSummary {
  messages: HistoryMessage[];
}

export interface ListSessionsQuery {
  source?: HistorySource;
  channel?: HistoryChannel;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface ListSessionsResult {
  total: number;
  sessions: SessionSummary[];
}

export interface HistoryStats {
  totalSessions: number;
  bySource: Record<HistorySource, number>;
  byChannel: Record<HistoryChannel, number>;
}

export interface SessionHistoryReaderOptions {
  /** Workspace cwd used by Pi (defaults to process.cwd()). */
  piCwd?: string;
  /** Explicit Pi session directory override (matches pi.sessionDir). */
  piSessionDir?: string;
  /** Workspace cwd used by Claude (defaults to process.cwd()). */
  claudeCwd?: string;
  /** Explicit Claude project session directory override (useful for testing). */
  claudeProjectDir?: string;
  /** Explicit path to .claude/sessions.json (useful for testing). */
  claudeSessionsMapPath?: string;
  /** Home directory override (useful for testing). */
  homeDir?: string;
}

interface ContentBlock {
  type?: string;
  text?: string;
  name?: string;
  input?: unknown;
  arguments?: unknown;
}

export function encodePiCwd(cwd: string): string {
  const normalized = resolve(cwd).replace(/^[/\\]+|[/\\]+$/g, "");
  const encoded = normalized.replace(/[:\\/]/g, "-");
  return `--${encoded}--`;
}

export function encodeClaudeCwd(cwd: string): string {
  const normalized = resolve(cwd).replace(/^[/\\]+|[/\\]+$/g, "");
  return normalized.replace(/[^a-zA-Z0-9-]/g, "-");
}

export function inferChannel(sessionId: string): HistoryChannel {
  const lower = sessionId.toLowerCase();
  if (lower.startsWith("qq-")) return "qq";
  if (lower.startsWith("dingtalk-")) return "dingtalk";
  if (lower.startsWith("code-assistant-")) return "task";
  return "other";
}

function summarizeInput(input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined;
  try {
    const raw = typeof input === "string" ? input : JSON.stringify(input);
    return raw.length > 160 ? `${raw.slice(0, 157)}...` : raw;
  } catch {
    return undefined;
  }
}

function extractBlocks(content: unknown): {
  text: string;
  toolCalls: ToolCallSummary[];
  hasNonToolResult: boolean;
} {
  if (typeof content === "string") {
    const trimmed = content.trim();
    return { text: trimmed, toolCalls: [], hasNonToolResult: trimmed.length > 0 };
  }
  if (!Array.isArray(content)) {
    return { text: "", toolCalls: [], hasNonToolResult: false };
  }

  const textParts: string[] = [];
  const toolCalls: ToolCallSummary[] = [];
  let hasNonToolResult = false;

  for (const raw of content) {
    if (!raw || typeof raw !== "object") continue;
    const block = raw as ContentBlock;
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      textParts.push(block.text.trim());
      hasNonToolResult = true;
    } else if (block.type === "image" || block.type === "image_url") {
      textParts.push("[图片]");
      hasNonToolResult = true;
    } else if ((block.type === "tool_use" || block.type === "toolCall") && typeof block.name === "string") {
      toolCalls.push({
        name: block.name,
        inputPreview: summarizeInput(block.input ?? block.arguments),
      });
      hasNonToolResult = true;
    }
  }

  return {
    text: textParts.join("\n").trim(),
    toolCalls,
    hasNonToolResult,
  };
}

function truncatePreview(text: string, maxLen = 120): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 3)}...`;
}

function asNonNegativeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function extractUsage(raw: unknown): MessageUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const hasPiFields = "input" in u || "cacheRead" in u || "output" in u;
  const hasClaudeFields = "input_tokens" in u || "cache_read_input_tokens" in u || "output_tokens" in u;
  if (!hasPiFields && !hasClaudeFields) return undefined;

  const inputTokens = asNonNegativeNumber(hasPiFields ? u.input : u.input_tokens);
  const cacheReadTokens = asNonNegativeNumber(hasPiFields ? u.cacheRead : u.cache_read_input_tokens);
  const cacheWriteTokens = asNonNegativeNumber(hasPiFields ? u.cacheWrite : u.cache_creation_input_tokens);
  const outputTokens = asNonNegativeNumber(hasPiFields ? u.output : u.output_tokens);
  const contextTokens = inputTokens + cacheReadTokens + cacheWriteTokens;

  if (contextTokens === 0 && outputTokens === 0) return undefined;

  return {
    contextTokens,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    cacheHitRate: contextTokens > 0 ? cacheReadTokens / contextTokens : undefined,
  };
}

function findLastUsage(messages: readonly HistoryMessage[]): MessageUsage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.usage) return messages[i]!.usage;
  }
  return undefined;
}

function safeJsonLines(filePath: string): Record<string, unknown>[] {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const rows: Record<string, unknown>[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        rows.push(parsed as Record<string, unknown>);
      }
    } catch {
      // skip malformed trailing line
    }
  }
  return rows;
}

function parsePiFile(filePath: string): SessionDetail | undefined {
  const rows = safeJsonLines(filePath);
  if (rows.length === 0) return undefined;

  const fileStem = basename(filePath, ".jsonl");
  const stat = statSync(filePath);
  let sessionId = fileStem;
  let createdAt = stat.birthtime.toISOString();
  let updatedAt = stat.mtime.toISOString();
  let model: string | undefined;
  const messages: HistoryMessage[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const rowType = row.type;
    const ts = typeof row.timestamp === "string" ? row.timestamp : undefined;

    if (rowType === "session") {
      if (typeof row.id === "string" && row.id.trim()) {
        sessionId = row.id.trim();
      }
      if (ts) {
        createdAt = ts;
      }
      continue;
    }

    if (rowType === "model_change") {
      const provider = typeof row.provider === "string" ? row.provider : "";
      const modelId = typeof row.modelId === "string" ? row.modelId : "";
      if (modelId) {
        model = provider ? `${provider}/${modelId}` : modelId;
      }
      continue;
    }

    if (rowType !== "message") continue;
    const msg = row.message as Record<string, unknown> | undefined;
    if (!msg || typeof msg !== "object") continue;

    const role = msg.role;
    if (role !== "user" && role !== "assistant") continue;

    const { text, toolCalls } = extractBlocks(msg.content);
    if (!text && toolCalls.length === 0) continue;

    const msgTs = ts ?? (typeof msg.timestamp === "number" ? new Date(msg.timestamp).toISOString() : updatedAt);
    updatedAt = msgTs;
    const usage = role === "assistant" ? extractUsage(msg.usage) : undefined;

    messages.push({
      id: typeof row.id === "string" ? row.id : `pi-${i}`,
      role,
      text,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      usage,
      timestamp: msgTs,
    });
  }

  if (messages.length === 0) return undefined;

  const firstUser = messages.find((m) => m.role === "user" && m.text);
  const preview = truncatePreview(firstUser?.text || messages[0]!.text || "(无文本内容)");
  const lastUsage = findLastUsage(messages);

  return {
    source: "pi",
    id: fileStem,
    sessionId,
    channel: inferChannel(sessionId),
    model,
    messageCount: messages.length,
    lastContextTokens: lastUsage?.contextTokens,
    lastCacheHitRate: lastUsage?.cacheHitRate,
    preview,
    createdAt,
    updatedAt,
    messages,
  };
}

function parseClaudeFile(filePath: string, uuidToSessionId: Map<string, string>): SessionDetail | undefined {
  const rows = safeJsonLines(filePath);
  if (rows.length === 0) return undefined;

  const uuid = basename(filePath, ".jsonl");
  const stat = statSync(filePath);
  const sessionId = uuidToSessionId.get(uuid) ?? uuid;
  let createdAt: string | undefined;
  let updatedAt = stat.mtime.toISOString();
  let model: string | undefined;

  const messages: HistoryMessage[] = [];
  const assistantIndexByMsgId = new Map<string, number>();

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const rowType = row.type;
    const ts = typeof row.timestamp === "string" ? row.timestamp : undefined;

    if (rowType !== "user" && rowType !== "assistant") continue;
    const msg = row.message as Record<string, unknown> | undefined;
    if (!msg || typeof msg !== "object") continue;

    if (typeof msg.model === "string" && msg.model.trim()) {
      model = msg.model.trim();
    }

    const { text, toolCalls, hasNonToolResult } = extractBlocks(msg.content);
    if (!hasNonToolResult) continue;

    const msgTs = ts ?? updatedAt;
    if (!createdAt) createdAt = msgTs;
    updatedAt = msgTs;

    if (rowType === "assistant") {
      const usage = extractUsage(msg.usage);
      const apiMsgId = typeof msg.id === "string" ? msg.id : undefined;
      const existingIdx = apiMsgId ? assistantIndexByMsgId.get(apiMsgId) : undefined;
      if (existingIdx !== undefined) {
        const existing = messages[existingIdx]!;
        if (text) {
          existing.text = existing.text ? `${existing.text}\n${text}` : text;
        }
        if (toolCalls.length > 0) {
          existing.toolCalls = [...(existing.toolCalls ?? []), ...toolCalls];
        }
        if (usage) {
          existing.usage = usage;
        }
        existing.timestamp = msgTs;
        continue;
      }

      const newIdx = messages.length;
      messages.push({
        id: apiMsgId ?? (typeof row.uuid === "string" ? row.uuid : `claude-${i}`),
        role: "assistant",
        text,
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        usage,
        timestamp: msgTs,
      });
      if (apiMsgId) {
        assistantIndexByMsgId.set(apiMsgId, newIdx);
      }
    } else {
      messages.push({
        id: typeof row.uuid === "string" ? row.uuid : `claude-${i}`,
        role: "user",
        text,
        timestamp: msgTs,
      });
    }
  }

  if (messages.length === 0) return undefined;

  const firstUser = messages.find((m) => m.role === "user" && m.text);
  const preview = truncatePreview(firstUser?.text || messages[0]!.text || "(无文本内容)");
  const lastUsage = findLastUsage(messages);

  return {
    source: "claude",
    id: uuid,
    sessionId,
    channel: inferChannel(sessionId),
    model,
    messageCount: messages.length,
    lastContextTokens: lastUsage?.contextTokens,
    lastCacheHitRate: lastUsage?.cacheHitRate,
    preview,
    createdAt: createdAt ?? stat.birthtime.toISOString(),
    updatedAt,
    messages,
  };
}

interface CachedSummaryEntry {
  mtimeMs: number;
  size: number;
  mapMtimeMs?: number;
  summary?: SessionSummary;
}

export class SessionHistoryReader {
  private readonly piSessionDir: string;
  private readonly claudeProjectDirs: readonly string[];
  private readonly claudeSessionsMapPath: string;
  private readonly summaryCache = new Map<string, CachedSummaryEntry>();

  constructor(options: SessionHistoryReaderOptions = {}) {
    const home = options.homeDir ?? homedir();
    const piCwd = resolve(options.piCwd ?? process.cwd());
    const claudeCwd = resolve(options.claudeCwd ?? process.cwd());

    this.piSessionDir = options.piSessionDir
      ? resolve(options.piSessionDir)
      : join(home, ".pi", "agent", "sessions", encodePiCwd(piCwd));

    if (options.claudeProjectDir) {
      this.claudeProjectDirs = [resolve(options.claudeProjectDir)];
    } else {
      const sandboxProjectDir = join(
        home,
        ".claude",
        "projects",
        encodeClaudeCwd(resolveClaudeSandboxCwd(claudeCwd))
      );
      const legacyProjectDir = join(home, ".claude", "projects", encodeClaudeCwd(claudeCwd));
      this.claudeProjectDirs = Array.from(new Set([sandboxProjectDir, legacyProjectDir]));
    }

    this.claudeSessionsMapPath = options.claudeSessionsMapPath
      ? resolve(options.claudeSessionsMapPath)
      : join(claudeCwd, ".claude", "sessions.json");
  }

  private loadClaudeUuidMap(): Map<string, string> {
    const map = new Map<string, string>();
    if (!existsSync(this.claudeSessionsMapPath)) {
      return map;
    }
    try {
      const raw = JSON.parse(readFileSync(this.claudeSessionsMapPath, "utf8")) as Record<
        string,
        { uuid?: string }
      >;
      for (const [sessionId, entry] of Object.entries(raw)) {
        if (entry && typeof entry.uuid === "string") {
          map.set(entry.uuid, sessionId);
        }
      }
    } catch {
      // ignore corrupted sessions.json
    }
    return map;
  }

  private listJsonlFiles(dir: string): string[] {
    if (!existsSync(dir)) return [];
    try {
      return readdirSync(dir)
        .filter((name) => name.endsWith(".jsonl"))
        .map((name) => join(dir, name));
    } catch {
      return [];
    }
  }

  private getFileMtime(filePath: string): number | undefined {
    try {
      return statSync(filePath).mtimeMs;
    } catch {
      return undefined;
    }
  }

  private loadCachedSummary(
    filePath: string,
    source: HistorySource,
    uuidMap: Map<string, string> | undefined,
    mapMtimeMs: number | undefined
  ): SessionSummary | undefined {
    let stat: { mtimeMs: number; size: number };
    try {
      stat = statSync(filePath);
    } catch {
      this.summaryCache.delete(filePath);
      return undefined;
    }
    const cached = this.summaryCache.get(filePath);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size &&
      cached.mapMtimeMs === mapMtimeMs
    ) {
      return cached.summary;
    }

    const detail =
      source === "pi"
        ? parsePiFile(filePath)
        : parseClaudeFile(filePath, uuidMap ?? new Map<string, string>());
    const summary = detail
      ? (({ messages: _messages, ...rest }) => rest)(detail)
      : undefined;
    this.summaryCache.set(filePath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      mapMtimeMs,
      summary,
    });
    return summary;
  }

  private loadAllSessions(sourceFilter?: HistorySource): SessionSummary[] {
    const summaries: SessionSummary[] = [];
    const seen = new Set<string>();

    if (!sourceFilter || sourceFilter === "pi") {
      for (const filePath of this.listJsonlFiles(this.piSessionDir)) {
        seen.add(filePath);
        const summary = this.loadCachedSummary(filePath, "pi", undefined, undefined);
        if (summary) {
          summaries.push(summary);
        }
      }
    }

    if (!sourceFilter || sourceFilter === "claude") {
      const mapMtimeMs = this.getFileMtime(this.claudeSessionsMapPath);
      const uuidMap = this.loadClaudeUuidMap();
      const seenClaudeIds = new Set<string>();
      for (const dir of this.claudeProjectDirs) {
        for (const filePath of this.listJsonlFiles(dir)) {
          const id = basename(filePath, ".jsonl");
          if (seenClaudeIds.has(id)) {
            continue;
          }
          seenClaudeIds.add(id);
          seen.add(filePath);
          const summary = this.loadCachedSummary(filePath, "claude", uuidMap, mapMtimeMs);
          if (summary) {
            summaries.push(summary);
          }
        }
      }
    }

    if (!sourceFilter) {
      for (const key of this.summaryCache.keys()) {
        if (!seen.has(key)) {
          this.summaryCache.delete(key);
        }
      }
    }

    summaries.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return summaries;
  }

  listSessions(query: ListSessionsQuery = {}): ListSessionsResult {
    let sessions = this.loadAllSessions(query.source);

    if (query.channel) {
      sessions = sessions.filter((s) => s.channel === query.channel);
    }

    if (query.q && query.q.trim()) {
      const needle = query.q.trim().toLowerCase();
      sessions = sessions.filter(
        (s) =>
          s.sessionId.toLowerCase().includes(needle) ||
          s.id.toLowerCase().includes(needle) ||
          s.preview.toLowerCase().includes(needle)
      );
    }

    const total = sessions.length;
    const offset = Math.max(0, query.offset ?? 0);
    const limit = Math.max(1, Math.min(200, query.limit ?? 50));

    return {
      total,
      sessions: sessions.slice(offset, offset + limit),
    };
  }

  getSession(source: HistorySource, id: string): SessionDetail | undefined {
    // Prevent path traversal via id.
    if (!id || id.includes("/") || id.includes("\\") || id.includes("..")) {
      return undefined;
    }

    if (source === "pi") {
      const filePath = join(this.piSessionDir, `${id}.jsonl`);
      if (!existsSync(filePath)) return undefined;
      return parsePiFile(filePath);
    }

    const uuidMap = this.loadClaudeUuidMap();
    for (const dir of this.claudeProjectDirs) {
      const filePath = join(dir, `${id}.jsonl`);
      if (existsSync(filePath)) {
        return parseClaudeFile(filePath, uuidMap);
      }
    }
    return undefined;
  }

  getStats(): HistoryStats {
    const all = this.loadAllSessions();
    const bySource: Record<HistorySource, number> = { pi: 0, claude: 0 };
    const byChannel: Record<HistoryChannel, number> = { qq: 0, dingtalk: 0, task: 0, other: 0 };

    for (const s of all) {
      bySource[s.source]++;
      byChannel[s.channel]++;
    }

    return {
      totalSessions: all.length,
      bySource,
      byChannel,
    };
  }
}
