import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReplyTarget } from "@tencent-connect/qqbot-nodejs";
import { ReplyLimiter } from "@tencent-connect/qqbot-nodejs/protocol";
import {
  buildQQSessionId,
  deliverQQText,
  formatQQIdReply,
  formatQQPrompt,
  formatQQSenderName,
  sanitizeQQSessionSegment,
} from "./qq";
import { createQQLogger } from "./qq-logger";

describe("QQ session and prompt helpers", () => {
  test("sanitizeQQSessionSegment cleans unsafe chars and trims leading/trailing symbols", () => {
    expect(sanitizeQQSessionSegment("ABC123")).toBe("ABC123");
    expect(sanitizeQQSessionSegment("__a+b/c=d__")).toBe("a_b_c_d");
    expect(sanitizeQQSessionSegment("___---___")).toBe("default");
    expect(sanitizeQQSessionSegment("")).toBe("default");
  });

  test("buildQQSessionId builds c2c and group ids with sanitized segment", () => {
    expect(buildQQSessionId("c2c", "user+123=")).toBe("qq-c2c-user_123");
    expect(buildQQSessionId("group", "grp/456==")).toBe("qq-group-grp_456");
  });

  test("formatQQSenderName prefers trimmed name and falls back to id prefix", () => {
    expect(formatQQSenderName({ id: "1234567890", name: "  Alice  " })).toBe("Alice");
    expect(formatQQSenderName({ id: "1234567890", name: "   " })).toBe("12345678");
    expect(formatQQSenderName({ id: "abcdef123456" })).toBe("abcdef12");
  });

  test("formatQQPrompt prefixes non-command group messages only", () => {
    expect(formatQQPrompt("hello", false, "Alice")).toBe("hello");
    expect(formatQQPrompt("hello", true, "Alice")).toBe("[群成员 Alice]: hello");
    for (const cmd of ["/new", "/reset", "/cancel", "/stop"]) {
      expect(formatQQPrompt(cmd, true, "Alice")).toBe(cmd);
    }
  });

  test("formatQQIdReply renders group and c2c identifiers", () => {
    const groupText = formatQQIdReply({
      channelKey: "qq-main",
      scope: "group",
      targetId: "grp_1",
      authorId: "mem_1",
      sessionId: "qq-group-grp_1",
    });
    expect(groupText).toContain("channelKey: `qq-main`");
    expect(groupText).toContain("group_openid: `grp_1`");
    expect(groupText).toContain("member_openid: `mem_1`");
    expect(groupText).toContain("sessionId: `qq-group-grp_1`");

    const c2cText = formatQQIdReply({
      channelKey: "qq-main",
      scope: "c2c",
      targetId: "usr_1",
      authorId: "usr_1",
      sessionId: "qq-c2c-usr_1",
    });
    expect(c2cText).toContain("user_openid: `usr_1`");
    expect(c2cText).not.toContain("member_openid");
    expect(c2cText).toContain("sessionId: `qq-c2c-usr_1`");
  });
});

describe("deliverQQText", () => {
  test("preserves msgId on passive replies and records in ReplyLimiter", async () => {
    const sent: Array<{ target: ReplyTarget; chunk: string }> = [];
    const limiter = new ReplyLimiter({ limit: 4 });
    const replyTarget: ReplyTarget = { scope: "group", targetId: "g1", msgId: "m1" };

    await deliverQQText({
      content: "hi there",
      replyTarget,
      replyLimiter: limiter,
      chunkDelayMs: 0,
      sendText: async (target, chunk) => {
        sent.push({ target, chunk });
      },
    });

    expect(sent).toEqual([{ target: { scope: "group", targetId: "g1", msgId: "m1" }, chunk: "hi there" }]);
    expect(limiter.checkLimit("m1").remaining).toBe(3);
  });

  test("splits long text and falls back to proactive when ReplyLimiter is exhausted", async () => {
    const sent: Array<{ target: ReplyTarget; chunk: string }> = [];
    const reports: Array<{ chunkIndex: number; fallbackProactive: boolean; ok: boolean }> = [];
    const limiter = new ReplyLimiter({ limit: 2 });
    const replyTarget: ReplyTarget = { scope: "group", targetId: "g1", msgId: "m2" };
    const content = [
      "a".repeat(25),
      "b".repeat(25),
      "c".repeat(25),
    ].join("\n\n");

    await deliverQQText({
      content,
      replyTarget,
      replyLimiter: limiter,
      maxChunkChars: 30,
      chunkDelayMs: 0,
      sendText: async (target, chunk) => {
        sent.push({ target, chunk });
      },
      onChunkResult: (info) => {
        reports.push({
          chunkIndex: info.chunkIndex,
          fallbackProactive: info.fallbackProactive,
          ok: info.ok,
        });
      },
    });

    expect(sent).toHaveLength(3);
    expect(sent[0]?.target.msgId).toBe("m2");
    expect(sent[1]?.target.msgId).toBe("m2");
    expect(sent[2]?.target.msgId).toBeUndefined();
    expect(reports).toEqual([
      { chunkIndex: 0, fallbackProactive: false, ok: true },
      { chunkIndex: 1, fallbackProactive: false, ok: true },
      { chunkIndex: 2, fallbackProactive: true, ok: true },
    ]);
  });

  test("falls back to proactive when passive sendText throws", async () => {
    const sent: Array<{ target: ReplyTarget; chunk: string }> = [];
    const reports: Array<{ fallbackProactive: boolean; ok: boolean }> = [];

    await deliverQQText({
      content: "hello",
      replyTarget: { scope: "c2c", targetId: "u1", msgId: "m3" },
      chunkDelayMs: 0,
      sendText: async (target, chunk) => {
        sent.push({ target, chunk });
        if (target.msgId) {
          throw new Error("passive limit exceeded");
        }
      },
      onChunkResult: (info) => {
        reports.push({ fallbackProactive: info.fallbackProactive, ok: info.ok });
      },
    });

    expect(sent).toEqual([
      { target: { scope: "c2c", targetId: "u1", msgId: "m3" }, chunk: "hello" },
      { target: { scope: "c2c", targetId: "u1" }, chunk: "hello" },
    ]);
    expect(reports).toEqual([{ fallbackProactive: true, ok: true }]);
  });

  test("sends proactive directly when msgId is absent", async () => {
    const sent: Array<{ target: ReplyTarget; chunk: string }> = [];

    await deliverQQText({
      content: "scheduled push",
      replyTarget: { scope: "group", targetId: "g9" },
      chunkDelayMs: 0,
      sendText: async (target, chunk) => {
        sent.push({ target, chunk });
      },
    });

    expect(sent).toEqual([{ target: { scope: "group", targetId: "g9" }, chunk: "scheduled push" }]);
  });
});

describe("createQQLogger", () => {
  test("writes daily JSONL log and prunes expired files", () => {
    const dir = mkdtempSync(join(tmpdir(), "qq-logger-test-"));
    try {
      const oldFile = join(dir, "qq-2026-12-01.jsonl");
      const keepFile = join(dir, "qq-2026-12-20.jsonl");
      writeFileSync(oldFile, "{}\n", "utf8");
      writeFileSync(keepFile, "{}\n", "utf8");

      const logger = createQQLogger(dir, () => new Date("2026-12-29T12:00:00+08:00"), 14);
      logger.log({
        type: "inbound",
        label: "qq-main",
        rawEventType: "GROUP_MESSAGE_CREATE",
        kind: "group",
        messageId: "msg_1",
        groupOpenid: "grp_1",
        authorId: "mem_1",
        content: "hi",
        attachmentCount: 0,
        hasQuote: false,
        mentionsCount: 0,
      });

      const files = readdirSync(dir).sort();
      expect(files).toEqual(["qq-2026-12-20.jsonl", "qq-2026-12-29.jsonl"]);

      const lines = readFileSync(join(dir, "qq-2026-12-29.jsonl"), "utf8").trim().split("\n");
      expect(lines).toHaveLength(1);
      const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
      expect(parsed.type).toBe("inbound");
      expect(parsed.rawEventType).toBe("GROUP_MESSAGE_CREATE");
      expect(typeof parsed.ts).toBe("string");
      expect(parsed.ts as string).toMatch(/^2026-12-29T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/);
      expect(Date.parse(parsed.ts as string)).toBe(Date.parse("2026-12-29T12:00:00+08:00"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
