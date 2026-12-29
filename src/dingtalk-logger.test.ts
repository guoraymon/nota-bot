import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDingTalkLogger, redactWebhookUrl, sanitizeInboundPayload } from "./dingtalk-logger";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("dingtalk-logger", () => {
  it("redacts query tokens in sessionWebhook while keeping other inbound fields", () => {
    const raw = {
      conversationType: "2",
      msgtype: "text",
      senderNick: "Alice",
      sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=secret123&sign=abc",
      text: {
        content: "hello",
        isReplyMsg: true,
        repliedMsg: { msgType: "markdown", content: { text: "quoted" } },
      },
    };

    const sanitized = sanitizeInboundPayload(raw) as typeof raw;
    expect(sanitized.sessionWebhook).toBe(
      "https://oapi.dingtalk.com/robot/sendBySession?session=***&sign=***"
    );
    expect(sanitized.text).toEqual(raw.text);
    // Does not mutate original object
    expect(raw.sessionWebhook).toContain("secret123");
    expect(redactWebhookUrl("not-a-url")).toBe("[redacted]");
  });

  it("appends daily JSONL records for inbound and outbound traffic", () => {
    const dir = mkdtempSync(join(tmpdir(), "nota-bot-dtlog-"));
    tempDirs.push(dir);
    const fixedDate = new Date(2026, 11, 29, 9, 30, 15, 123);
    const logger = createDingTalkLogger(dir, () => fixedDate);

    logger.log({
      type: "inbound",
      messageId: "msg-1",
      raw: sanitizeInboundPayload({
        msgtype: "text",
        sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=xyz",
      }),
    });
    logger.log({
      type: "outbound_webhook",
      sessionId: "dingtalk-c2c-u1",
      isGroup: false,
      bubbleIndex: 0,
      bubbleCount: 1,
      payload: { msgtype: "text", text: { content: "hi" } },
      ok: true,
      status: 200,
      responseBody: '{"errcode":0,"errmsg":"ok"}',
      durationMs: 42,
    });

    const content = readFileSync(join(dir, "dingtalk-2026-12-29.jsonl"), "utf8").trim();
    const lines = content.split("\n").map((line) => JSON.parse(line));
    expect(lines).toHaveLength(2);
    expect(lines[0].ts).toMatch(/^2026-12-29T09:30:15\.123[+-]\d{2}:\d{2}$/);
    expect(lines[0].type).toBe("inbound");
    expect(lines[0].raw.sessionWebhook).toBe("https://oapi.dingtalk.com/robot/sendBySession?session=***");
    expect(lines[1].type).toBe("outbound_webhook");
    expect(lines[1].status).toBe(200);
    expect(lines[1].responseBody).toBe('{"errcode":0,"errmsg":"ok"}');
  });

  it("prunes daily JSONL logs older than retentionDays", () => {
    const dir = mkdtempSync(join(tmpdir(), "nota-bot-dtlog-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "dingtalk-2026-12-01.jsonl"), "{}\n", "utf8");
    writeFileSync(join(dir, "dingtalk-2026-12-20.jsonl"), "{}\n", "utf8");
    const fixedDate = new Date(2026, 11, 29, 10, 0, 0, 0);
    const logger = createDingTalkLogger(dir, () => fixedDate, 14);

    logger.log({
      type: "inbound_ignored",
      reason: "test",
    });

    expect(existsSync(join(dir, "dingtalk-2026-12-01.jsonl"))).toBe(false);
    expect(existsSync(join(dir, "dingtalk-2026-12-20.jsonl"))).toBe(true);
    expect(existsSync(join(dir, "dingtalk-2026-12-29.jsonl"))).toBe(true);
  });
});
