import { appendFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

export type QQLogEvent =
  | {
      type: "inbound";
      label: string;
      rawEventType: string;
      kind: string;
      messageId: string;
      groupOpenid?: string;
      authorId: string;
      authorName?: string;
      content: string;
      attachmentCount: number;
      attachments?: Array<{
        contentType?: string;
        filename?: string;
        width?: number;
        height?: number;
        size?: number;
      }>;
      hasQuote: boolean;
      mentionsCount: number;
    }
  | {
      type: "inbound_ignored";
      label: string;
      rawEventType?: string;
      messageId?: string;
      reason: string;
      scope?: string;
    }
  | {
      type: "outbound_reply";
      label: string;
      sessionId: string;
      scope: "c2c" | "group";
      targetId: string;
      msgId?: string;
      fallbackProactive?: boolean;
      chunkIndex: number;
      chunkCount: number;
      ok: boolean;
      error?: string;
      durationMs: number;
    }
  | {
      type: "outbound_image";
      label: string;
      sessionId?: string;
      scope: "c2c" | "group";
      targetId: string;
      msgId?: string;
      fallbackProactive?: boolean;
      stickerName?: string;
      filePath: string;
      ok: boolean;
      error?: string;
      durationMs: number;
    }
  | {
      type: "outbound_proactive";
      label: string;
      scope: "c2c" | "group";
      targetId: string;
      chunkIndex: number;
      chunkCount: number;
      ok: boolean;
      error?: string;
      durationMs: number;
    }
  | {
      type: "interject_decision";
      label: string;
      groupKey: string;
      action: "trigger_name" | "trigger_followup" | "trigger_ambient" | "skip" | "pause";
      reason: string;
    }
  | {
      type: "gateway_event";
      label: string;
      event: string;
      detail?: unknown;
    };

export interface QQLogger {
  log(event: QQLogEvent): void;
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

const LOG_FILENAME_RE = /^qq-(\d{4}-\d{2}-\d{2})\.jsonl$/;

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

export function createQQLogger(
  logDir = "logs",
  nowProvider: () => Date = () => new Date(),
  retentionDays = 14
): QQLogger {
  let dirReady = false;
  let lastPrunedDate: string | undefined;

  return {
    log(event: QQLogEvent): void {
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
        const filePath = join(logDir, `qq-${dateKey}.jsonl`);
        const record = {
          ts: formatLocalTimestamp(now),
          ...event,
        };
        appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
      } catch (err) {
        console.error("[QQ] failed to write traffic log:", err);
      }
    },
  };
}
