import { appendFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

export type DingTalkLogEvent =
  | {
      type: "inbound";
      messageId?: string;
      raw: unknown;
    }
  | {
      type: "inbound_parse_error";
      messageId?: string;
      rawText: string;
      error: string;
    }
  | {
      type: "inbound_ignored";
      messageId?: string;
      reason: string;
      conversationType?: string;
      msgtype?: string;
    }
  | {
      type: "outbound_webhook";
      sessionId: string;
      conversationId?: string;
      isGroup: boolean;
      bubbleIndex: number;
      bubbleCount: number;
      payload: unknown;
      ok: boolean;
      status?: number;
      responseBody?: string;
      error?: string;
      durationMs: number;
    }
  | {
      type: "outbound_image";
      sessionId: string;
      conversationId?: string;
      isGroup: boolean;
      stickerName?: string;
      filePath: string;
      ok: boolean;
      error?: string;
      durationMs: number;
    }
  | {
      type: "outbound_proactive";
      conversationId?: string;
      isGroup: boolean;
      chunkIndex: number;
      chunkCount: number;
      ok: boolean;
      error?: string;
      durationMs: number;
    };

export interface DingTalkLogger {
  log(event: DingTalkLogEvent): void;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function pad3(n: number): string {
  return String(n).padStart(3, "0");
}

function formatLocalDate(now: Date): string {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

function formatLocalTimestamp(now: Date): string {
  const offsetMin = -now.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const absOffset = Math.abs(offsetMin);
  const offsetStr = `${sign}${pad2(Math.floor(absOffset / 60))}:${pad2(absOffset % 60)}`;
  return (
    `${formatLocalDate(now)}T` +
    `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}.${pad3(now.getMilliseconds())}` +
    offsetStr
  );
}

export function redactWebhookUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    for (const key of url.searchParams.keys()) {
      url.searchParams.set(key, "***");
    }
    return url.toString();
  } catch {
    return "[redacted]";
  }
}

export function sanitizeInboundPayload(data: unknown): unknown {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return data;
  }
  const record = { ...(data as Record<string, unknown>) };
  if (typeof record.sessionWebhook === "string") {
    record.sessionWebhook = redactWebhookUrl(record.sessionWebhook);
  }
  return record;
}

const LOG_FILENAME_RE = /^dingtalk-(\d{4}-\d{2}-\d{2})\.jsonl$/;

function pruneOldLogs(logDir: string, now: Date, retentionDays: number): void {
  if (retentionDays <= 0) return;
  const cutoffMs = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) - retentionDays * 86_400_000;
  try {
    for (const entry of readdirSync(logDir)) {
      const match = LOG_FILENAME_RE.exec(entry);
      if (!match) continue;
      const [y, m, d] = match[1]!.split("-").map(Number);
      const fileDayMs = Date.UTC(y!, m! - 1, d!);
      if (fileDayMs < cutoffMs) {
        rmSync(join(logDir, entry), { force: true });
      }
    }
  } catch {
    // ignore cleanup failures
  }
}

export function createDingTalkLogger(
  logDir = "logs",
  nowProvider: () => Date = () => new Date(),
  retentionDays = 14
): DingTalkLogger {
  let dirReady = false;
  let lastPrunedDate: string | undefined;

  return {
    log(event: DingTalkLogEvent): void {
      try {
        if (!dirReady) {
          mkdirSync(logDir, { recursive: true });
          dirReady = true;
        }
        const now = nowProvider();
        const dateKey = formatLocalDate(now);
        if (lastPrunedDate !== dateKey) {
          pruneOldLogs(logDir, now, retentionDays);
          lastPrunedDate = dateKey;
        }
        const filePath = join(logDir, `dingtalk-${dateKey}.jsonl`);
        const record = {
          ts: formatLocalTimestamp(now),
          ...event,
        };
        appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
      } catch (err) {
        console.error("[DingTalk] failed to write traffic log:", err);
      }
    },
  };
}
