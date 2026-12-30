import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReplyTarget, ResolvedQuote } from "@tencent-connect/qqbot-nodejs";
import { ReplyLimiter } from "@tencent-connect/qqbot-nodejs/protocol";
import type { StickerLibrary } from "../stickers";
import {
  buildQQSessionId,
  deliverQQReply,
  deliverQQText,
  formatQQIdReply,
  formatQQPrompt,
  formatQQSenderName,
  sanitizeQQSessionSegment,
} from "./qq";
import { createQQLogger } from "./qq-logger";
import {
  DEFAULT_QQ_BARE_MENTION_PROMPT,
  DEFAULT_QQ_IMAGE_ONLY_PROMPT,
  DEFAULT_QQ_VIDEO_ONLY_PROMPT,
  MAX_QQ_IMAGES_PER_BATCH,
  MAX_QQ_VIDEOS_PER_BATCH,
  detectQQImageFormat,
  extractQQInput,
  mergeQQBatch,
  mergeQQImageUrls,
  normalizeQQMentions,
  resolveQQRawContent,
  saveNormalizedQQImage,
  stripQQBotMentions,
} from "./qq-parser";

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

  test("formatQQPrompt prefixes non-command group messages with mention/reply hints", () => {
    expect(formatQQPrompt("hello", false, "Alice")).toBe("hello");
    expect(formatQQPrompt("hello", true, "Alice")).toBe("[群成员 Alice]: hello");
    expect(formatQQPrompt("hello", true, "Alice", { wasMentioned: true })).toBe(
      "[群成员 Alice (@了你)]: hello"
    );
    expect(formatQQPrompt("hello", true, "Alice", { isReplyToBot: true })).toBe(
      "[群成员 Alice (回复了你)]: hello"
    );
    expect(
      formatQQPrompt("hello", true, "Alice", { wasMentioned: true, isReplyToBot: true })
    ).toBe("[群成员 Alice (@了你)]: hello");
    expect(formatQQPrompt("hello", false, "Alice", { isOwner: true })).toBe("[作者]: hello");
    expect(
      formatQQPrompt("hello", true, "Alice", { wasMentioned: true, isOwner: true })
    ).toBe("[群成员 Alice (@了你)] [作者]: hello");
    expect(formatQQPrompt("hello", true, "Alice", { isOwner: true })).toBe(
      "[群成员 Alice] [作者]: hello"
    );
    for (const cmd of ["/new", "/reset", "/cancel", "/stop"]) {
      expect(formatQQPrompt(cmd, true, "Alice", { wasMentioned: true, isOwner: true })).toBe(cmd);
    }
    const now = new Date("2026-12-30T07:38:45.000Z");
    expect(formatQQPrompt("hello", false, "Alice", { now, timeZone: "Asia/Shanghai" })).toBe(
      "[2026-12-30 周三 15:38] hello"
    );
    expect(
      formatQQPrompt("hello", false, "Alice", { isOwner: true, now, timeZone: "Asia/Shanghai" })
    ).toBe("[2026-12-30 周三 15:38] [作者]: hello");
    expect(
      formatQQPrompt("hello", true, "Alice", { wasMentioned: true, now, timeZone: "Asia/Shanghai" })
    ).toBe("[2026-12-30 周三 15:38] [群成员 Alice (@了你)]: hello");
    expect(
      formatQQPrompt("/new", true, "Alice", { wasMentioned: true, now, timeZone: "Asia/Shanghai" })
    ).toBe("/new");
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

describe("extractQQInput & batch helpers", () => {
  test("extracts images, voice ASR, video, and file attachments", () => {
    const parsed = extractQQInput({
      msg: {
        rawEventType: "GROUP_AT_MESSAGE_CREATE",
        content: "看看这个",
        attachments: [
          { content_type: "image/png", url: "//cdn.example.com/a.png", filename: "a.png" },
          { content_type: "audio/silk", url: "https://cdn.example.com/v.silk", asr_refer_text: "你好世界" },
          { content_type: "video/mp4", url: "https://cdn.example.com/v.mp4" },
          { content_type: "application/pdf", url: "https://cdn.example.com/doc.pdf", filename: "doc.pdf" },
        ],
      },
    });

    expect(parsed.imageUrls).toEqual(["https://cdn.example.com/a.png"]);
    expect(parsed.videoUrls).toEqual(["https://cdn.example.com/v.mp4"]);
    expect(parsed.text).toContain("看看这个");
    expect(parsed.text).toContain("[语音转文字: 你好世界]");
    expect(parsed.text).not.toContain("[视频]");
    expect(parsed.text).toContain("[文件: doc.pdf]");
    expect(parsed.hasMedia).toBe(true);
    expect(parsed.isMediaOnly).toBe(false);
    expect(parsed.historySummary).toContain("[图片]");
    expect(parsed.historySummary).toContain("[视频]");
  });

  test("extracts video-only messages, quoted videos, and caps merged videoUrls", () => {
    const videoOnly = extractQQInput({
      msg: {
        rawEventType: "GROUP_AT_MESSAGE_CREATE",
        content: "",
        attachments: [{ content_type: "video/mp4", url: "//cdn.example.com/only.mp4" }],
      },
    });
    expect(videoOnly.videoUrls).toEqual(["https://cdn.example.com/only.mp4"]);
    expect(videoOnly.isMediaOnly).toBe(true);
    expect(resolveQQRawContent(videoOnly)).toBe(DEFAULT_QQ_VIDEO_ONLY_PROMPT);

    const quotedVideo = extractQQInput({
      msg: {
        rawEventType: "GROUP_AT_MESSAGE_CREATE",
        content: "帮看下这个复现",
        refMsgIdx: "ref_v",
      },
      quote: {
        refKey: "ref_v",
        source: "msg_elements",
        rawContent: "",
        attachments: [{ contentType: "video/quicktime", url: "https://cdn.example.com/q.mov" }],
        text: "",
      },
    });
    expect(quotedVideo.quoteBlock).toContain("> [视频]");
    expect(quotedVideo.videoUrls).toEqual(["https://cdn.example.com/q.mov"]);

    const merged = mergeQQBatch(
      ["v1", "v2", "v1", "v3"].map((id, i) => ({
        parsed: extractQQInput({
          msg: {
            rawEventType: "GROUP_AT_MESSAGE_CREATE",
            content: "",
            attachments: [{ content_type: "video/mp4", url: `https://cdn.example.com/${id}.mp4` }],
          },
        }),
        meta: { i },
      }))
    );
    expect(merged.videoUrls).toHaveLength(MAX_QQ_VIDEOS_PER_BATCH);
    expect(merged.videoUrls).toEqual([
      "https://cdn.example.com/v1.mp4",
      "https://cdn.example.com/v2.mp4",
    ]);
    expect(merged.rawContent).toBe(DEFAULT_QQ_VIDEO_ONLY_PROMPT);
  });

  test("resolves quoted text and quoted images and detects reply to bot vs other", () => {
    const quoteBot: ResolvedQuote = {
      refKey: "ref_1",
      source: "msg_elements",
      rawContent: "刚才的报错日志",
      attachments: [
        { contentType: "image/jpeg", url: "https://cdn.example.com/q.jpg", filename: "q.jpg" },
      ],
      entry: {
        messageId: "ref_1",
        senderId: "bot_id",
        senderName: "bot",
        content: "刚才的报错日志",
        timestamp: "2026-12-29T00:00:00Z",
        isBot: true,
      },
      text: "刚才的报错日志",
    };

    const parsedBot = extractQQInput({
      msg: {
        rawEventType: "GROUP_MESSAGE_CREATE",
        content: "这里怎么修",
        refMsgIdx: "ref_1",
      },
      quote: quoteBot,
    });
    expect(parsedBot.isReplyToBot).toBe(true);
    expect(parsedBot.isReplyToOther).toBe(false);
    expect(parsedBot.quoteBlock).toContain("[引用 你 的消息]");
    expect(parsedBot.quoteBlock).toContain("> 刚才的报错日志");
    expect(parsedBot.imageUrls).toEqual(["https://cdn.example.com/q.jpg"]);

    const parsedOther = extractQQInput({
      msg: {
        rawEventType: "GROUP_MESSAGE_CREATE",
        content: "同意",
        refMsgIdx: "ref_2",
        mentions: [{ is_you: false, scope: "single", nickname: "Bob" }],
      },
    });
    expect(parsedOther.isReplyToBot).toBe(false);
    expect(parsedOther.isReplyToOther).toBe(true);
    expect(parsedOther.hasMentionOthers).toBe(true);
    expect(parsedOther.hasMentionEveryone).toBe(false);
  });

  test("keeps commands clean and handles mention-all flag", () => {
    const parsed = extractQQInput({
      msg: {
        rawEventType: "GROUP_AT_MESSAGE_CREATE",
        content: "/reset",
        refMsgIdx: "ref_1",
        attachments: [{ content_type: "image/png", url: "https://cdn.example.com/x.png" }],
        mentions: [{ scope: "all" }],
      },
    });
    expect(parsed.combinedText).toBe("/reset");
    expect(parsed.imageUrls).toEqual([]);
    expect(parsed.hasMentionEveryone).toBe(true);
  });

  test("resolveQQRawContent and mergeQQBatch handle image-only, bare-mention, and cap", () => {
    expect(resolveQQRawContent({ combinedText: "", imageUrls: ["https://x/1.png"] })).toBe(
      DEFAULT_QQ_IMAGE_ONLY_PROMPT
    );
    expect(resolveQQRawContent({ combinedText: "", imageUrls: [] })).toBe(
      DEFAULT_QQ_BARE_MENTION_PROMPT
    );

    const manyUrls = Array.from({ length: MAX_QQ_IMAGES_PER_BATCH + 2 }, (_, i) => `https://x/${i}.png`);
    const merged = mergeQQBatch([
      {
        parsed: extractQQInput({
          msg: {
            rawEventType: "GROUP_AT_MESSAGE_CREATE",
            content: "",
            attachments: manyUrls.slice(0, 4).map((url) => ({ content_type: "image/png", url })),
          },
        }),
        meta: { id: 1 },
      },
      {
        parsed: extractQQInput({
          msg: {
            rawEventType: "GROUP_AT_MESSAGE_CREATE",
            content: "帮我看下",
            attachments: manyUrls.slice(4).map((url) => ({ content_type: "image/png", url })),
          },
        }),
        meta: { id: 2 },
      },
    ]);
    expect(merged.rawContent).toBe("帮我看下");
    expect(merged.imageUrls).toHaveLength(MAX_QQ_IMAGES_PER_BATCH);
    expect(merged.latest).toEqual({ id: 2 });
  });

  test("extractQQInput extracts deduplicated mentionedUsers excluding bot and @all, and mergeQQBatch merges them", () => {
    const first = extractQQInput({
      msg: {
        rawEventType: "GROUP_MESSAGE_CREATE",
        content: "<@BOT> <@M1> <@U2> <@NO_NAME> 你好",
        mentions: [
          { is_you: true, id: "BOT", nickname: "小怜" },
          { scope: "all" },
          { is_you: false, member_openid: "M1", id: "ID1", nickname: "后端-刘振南" },
          { is_you: false, member_openid: "M1", id: "ID1_DUP", nickname: "重复" },
          { is_you: false, user_openid: "U2", id: "ID2", username: "Alice" },
          { is_you: false, id: "NO_NAME_OPENID" },
        ],
      },
    });
    expect(first.mentionedUsers).toEqual([
      { id: "M1", name: "后端-刘振南" },
      { id: "U2", name: "Alice" },
      { id: "NO_NAME_OPENID", name: "NO_NAME_" },
    ]);

    const cmd = extractQQInput({
      msg: {
        rawEventType: "GROUP_AT_MESSAGE_CREATE",
        content: "<@BOT> /reset",
        mentions: [
          { is_you: true, id: "BOT" },
          { is_you: false, member_openid: "M1", nickname: "后端-刘振南" },
        ],
      },
    });
    expect(cmd.mentionedUsers).toEqual([]);

    const second = extractQQInput({
      msg: {
        rawEventType: "GROUP_AT_MESSAGE_CREATE",
        content: "<@U2> <@M3> 补充",
        mentions: [
          { is_you: false, user_openid: "U2", nickname: "Alice" },
          { is_you: false, member_openid: "M3", nickname: "Bob" },
        ],
      },
    });
    const merged = mergeQQBatch([
      { parsed: first, meta: { id: 1 } },
      { parsed: second, meta: { id: 2 } },
    ]);
    expect(merged.mentionedUsers).toEqual([
      { id: "M1", name: "后端-刘振南" },
      { id: "U2", name: "Alice" },
      { id: "NO_NAME_OPENID", name: "NO_NAME_" },
      { id: "M3", name: "Bob" },
    ]);
  });

  test("stripQQBotMentions removes self openid/appId mentions while keeping other mentions", () => {
    const cleaned = stripQQBotMentions(
      "<@781E2AB52545388EEA7AE2F7C1F95502> <@!MEM_SELF> <@USER_SELF> <@1906840069> 你看 <@OTHER_OPENID> 说的对吗",
      [
        { is_you: true, id: "781E2AB52545388EEA7AE2F7C1F95502", member_openid: "MEM_SELF", user_openid: "USER_SELF" },
        { is_you: false, id: "OTHER_OPENID", scope: "single" },
        { scope: "all" },
      ],
      "1906840069"
    );
    expect(cleaned).toBe("你看 <@OTHER_OPENID> 说的对吗");
  });

  test("normalizeQQMentions strips self mention and maps other member openids to nicknames when available", () => {
    const normalized = normalizeQQMentions(
      "<@781E2AB52545388EEA7AE2F7C1F95502> <@A2044F3AC281FFAAD976B2762A67D211> <@!USER_2> <@NO_NAME> 这是徐哥~",
      [
        { is_you: true, id: "781E2AB52545388EEA7AE2F7C1F95502", scope: "single" },
        { is_you: false, id: "A2044F3AC281FFAAD976B2762A67D211", nickname: "两年半泡仔", scope: "single" },
        { is_you: false, member_openid: "USER_2", username: "老王", scope: "single" },
        { is_you: false, id: "NO_NAME", scope: "single" },
      ]
    );
    expect(normalized).toBe("@两年半泡仔 @老王 <@NO_NAME> 这是徐哥~");

    const parsed = extractQQInput({
      msg: {
        rawEventType: "GROUP_MESSAGE_CREATE",
        content: "<@781E2AB52545388EEA7AE2F7C1F95502> <@A2044F3AC281FFAAD976B2762A67D211> 是他",
        mentions: [
          { is_you: true, id: "781E2AB52545388EEA7AE2F7C1F95502", scope: "single" },
          { is_you: false, id: "A2044F3AC281FFAAD976B2762A67D211", nickname: "两年半泡仔", scope: "single" },
        ],
      },
    });
    expect(parsed.text).toBe("@两年半泡仔 是他");
    expect(parsed.hasMentionOthers).toBe(true);
  });

  test("extractQQInput strips bot_openid mention for commands and bare mentions in GROUP_MESSAGE_CREATE", () => {
    const botMention = [{ is_you: true, id: "781E2AB52545388EEA7AE2F7C1F95502", scope: "single" as const }];

    const cmdNew = extractQQInput({
      msg: {
        rawEventType: "GROUP_MESSAGE_CREATE",
        content: "<@781E2AB52545388EEA7AE2F7C1F95502> /new",
        mentions: botMention,
        attachments: [{ content_type: "image/png", url: "https://cdn.example.com/ignored.png" }],
      },
    });
    expect(cmdNew.text).toBe("/new");
    expect(cmdNew.combinedText).toBe("/new");
    expect(cmdNew.imageUrls).toEqual([]);

    const cmdId = extractQQInput({
      msg: {
        rawEventType: "GROUP_MESSAGE_CREATE",
        content: "<@!781E2AB52545388EEA7AE2F7C1F95502> /id",
        mentions: botMention,
      },
    });
    expect(cmdId.combinedText).toBe("/id");

    const bare = extractQQInput({
      msg: {
        rawEventType: "GROUP_MESSAGE_CREATE",
        content: "<@781E2AB52545388EEA7AE2F7C1F95502>  ",
        mentions: botMention,
      },
    });
    expect(bare.text).toBe("");
    expect(bare.isMediaOnly).toBe(true);
    expect(resolveQQRawContent(bare)).toBe(DEFAULT_QQ_BARE_MENTION_PROMPT);
  });

  test("extractQQInput strips empty unknown face placeholder only when paired with an image attachment", () => {
    const stickerOnly = extractQQInput({
      msg: {
        rawEventType: "GROUP_MESSAGE_CREATE",
        content: "【表情: 未知表情】",
        attachments: [{ content_type: "image/gif", url: "//cdn.example.com/meme.gif", filename: "meme.gif" }],
      },
    });
    expect(stickerOnly.text).toBe("");
    expect(stickerOnly.isMediaOnly).toBe(true);
    expect(stickerOnly.historySummary).toBe("[表情包]");
    expect(stickerOnly.imageUrls).toEqual(["https://cdn.example.com/meme.gif"]);

    const textWithSticker = extractQQInput({
      msg: {
        rawEventType: "GROUP_MESSAGE_CREATE",
        content: "哈哈哈 【表情: 未知表情】",
        attachments: [{ content_type: "image/webp", url: "https://cdn.example.com/s.webp" }],
      },
    });
    expect(textWithSticker.text).toBe("哈哈哈");
    expect(textWithSticker.isMediaOnly).toBe(false);
    expect(textWithSticker.historySummary).toBe("哈哈哈 [表情包]");

    const placeholderWithoutImage = extractQQInput({
      msg: {
        rawEventType: "GROUP_MESSAGE_CREATE",
        content: "【表情: 未知表情】",
      },
    });
    expect(placeholderWithoutImage.text).toBe("【表情: 未知表情】");
    expect(placeholderWithoutImage.isMediaOnly).toBe(false);
  });

  test("detectQQImageFormat detects JPEG, PNG, APNG, GIF, WebP, BMP, and unknown", () => {
    expect(detectQQImageFormat(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("jpeg");
    expect(
      detectQQImageFormat(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
      )
    ).toBe("png");
    const apng = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0, 0, 0, 0, 0x61, 0x63, 0x54, 0x4c, 0, 0, 0, 0,
    ]);
    expect(detectQQImageFormat(apng)).toBe("apng");
    expect(detectQQImageFormat(new TextEncoder().encode("GIF89a\x01\x00"))).toBe("gif");
    expect(detectQQImageFormat(new TextEncoder().encode("RIFF\x00\x00\x00\x00WEBP"))).toBe("webp");
    expect(detectQQImageFormat(new Uint8Array([0x42, 0x4d, 0, 0]))).toBe("bmp");
    expect(detectQQImageFormat(new TextEncoder().encode("<html>err</html>"))).toBe("unknown");
  });

  test("saveNormalizedQQImage writes static formats directly, rejects bad payloads, and normalizes GIF to PNG", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qq-img-norm-"));
    try {
      const pngBytes = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
      ]);
      const pngPath = await saveNormalizedQQImage(pngBytes, { dir, ffmpegBin: null });
      expect(pngPath.endsWith(".png")).toBe(true);

      const jpgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
      const jpgPath = await saveNormalizedQQImage(jpgBytes, { dir, ffmpegBin: null });
      expect(jpgPath.endsWith(".jpg")).toBe(true);

      await expect(saveNormalizedQQImage(new Uint8Array(0), { dir, ffmpegBin: null })).rejects.toThrow(
        "empty"
      );
      await expect(
        saveNormalizedQQImage(new TextEncoder().encode("<html>404</html>"), {
          dir,
          contentType: "text/html",
          ffmpegBin: null,
        })
      ).rejects.toThrow("not an image");

      const gifBytes = new Uint8Array(
        Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64")
      );
      const gifFallbackPath = await saveNormalizedQQImage(gifBytes, { dir, ffmpegBin: null });
      expect(gifFallbackPath.endsWith(".gif")).toBe(true);

      const apngBytes = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        0, 0, 0, 0, 0x61, 0x63, 0x54, 0x4c, 0, 0, 0, 0,
      ]);
      await expect(saveNormalizedQQImage(apngBytes, { dir, ffmpegBin: null })).rejects.toThrow(
        "ffmpeg"
      );

      if (Bun.which("ffmpeg")) {
        const convertedPath = await saveNormalizedQQImage(gifBytes, {
          dir,
          contentType: "image/gif",
        });
        expect(convertedPath.endsWith(".png")).toBe(true);
        const convertedBytes = new Uint8Array(readFileSync(convertedPath));
        expect(detectQQImageFormat(convertedBytes)).toBe("png");
        expect(readdirSync(dir).some((name) => name.includes("-raw"))).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("mergeQQImageUrls orders background before current, deduplicates, and caps with current priority", () => {
    expect(
      mergeQQImageUrls(
        ["https://x/bg1.png", "https://x/shared.png", "https://x/bg2.png"],
        ["https://x/shared.png", "https://x/cur1.png"]
      )
    ).toEqual([
      "https://x/bg1.png",
      "https://x/bg2.png",
      "https://x/shared.png",
      "https://x/cur1.png",
    ]);

    expect(
      mergeQQImageUrls(
        ["https://x/bg1.png", "https://x/bg2.png", "https://x/bg3.png", "https://x/bg4.png"],
        ["https://x/cur1.png", "https://x/cur2.png", "https://x/cur3.png"],
        5
      )
    ).toEqual([
      "https://x/bg3.png",
      "https://x/bg4.png",
      "https://x/cur1.png",
      "https://x/cur2.png",
      "https://x/cur3.png",
    ]);

    expect(
      mergeQQImageUrls(
        ["https://x/bg1.png"],
        ["https://x/c1.png", "https://x/c2.png", "https://x/c3.png"],
        2
      )
    ).toEqual(["https://x/c1.png", "https://x/c2.png"]);
  });
});

describe("deliverQQReply", () => {
  const fakeStickers = {
    extract(reply: string) {
      if (reply.includes("[sticker:happy]")) {
        return {
          text: reply.replace("[sticker:happy]", "").trim(),
          stickerPath: "/tmp/happy.png",
          stickerName: "happy",
        };
      }
      return { text: reply.trim() };
    },
  } as unknown as StickerLibrary;

  test("sends text then sticker and isolates sticker errors", async () => {
    const events: string[] = [];
    await deliverQQReply({
      rawReply: "太棒了\n[sticker:happy]",
      stickers: fakeStickers,
      replyTarget: { scope: "group", targetId: "g1", msgId: "m1" },
      chunkDelayMs: 0,
      stickerDelayMs: 0,
      sendText: async (_t, chunk) => {
        events.push(`text:${chunk}`);
      },
      sendImage: async (_t, path) => {
        events.push(`image:${path}`);
        throw new Error("upload quota");
      },
    });

    expect(events).toEqual([
      "text:太棒了",
      "image:/tmp/happy.png",
      "image:/tmp/happy.png",
    ]);
  });

  test("supports sticker-only reply with passive-to-proactive fallback", async () => {
    const sent: Array<{ target: ReplyTarget; path: string }> = [];
    await deliverQQReply({
      rawReply: "[sticker:happy]",
      stickers: fakeStickers,
      replyTarget: { scope: "c2c", targetId: "u1", msgId: "m2" },
      chunkDelayMs: 0,
      stickerDelayMs: 0,
      sendText: async () => {
        throw new Error("should not send text");
      },
      sendImage: async (target, path) => {
        sent.push({ target, path });
        if (target.msgId) {
          throw new Error("expired");
        }
      },
    });

    expect(sent).toEqual([
      { target: { scope: "c2c", targetId: "u1", msgId: "m2" }, path: "/tmp/happy.png" },
      { target: { scope: "c2c", targetId: "u1" }, path: "/tmp/happy.png" },
    ]);
  });

  test("segments passive multi-sentence replies and strips trailing periods while keeping !", async () => {
    const chunks: string[] = [];
    await deliverQQReply({
      rawReply: "哇，这视频太会整活啦！我刚刚看完。确实有意思。",
      replyTarget: { scope: "group", targetId: "g1", msgId: "m3" },
      chunkDelayMs: 0,
      stickerDelayMs: 0,
      sendText: async (_t, chunk) => {
        chunks.push(chunk);
      },
      sendImage: async () => undefined,
    });

    expect(chunks).toEqual(["哇，这视频太会整活啦！", "我刚刚看完", "确实有意思"]);
  });

  test("caps passive text bubbles at 3 when a sticker is attached so all stay within ReplyLimiter(4)", async () => {
    const limiter = new ReplyLimiter({ limit: 4 });
    const textReports: Array<{ fallbackProactive: boolean; ok: boolean }> = [];
    const imageReports: Array<{ fallbackProactive: boolean; ok: boolean }> = [];
    const chunks: string[] = [];

    await deliverQQReply({
      rawReply: "第一句挺有意思的。第二句接着补充一下。第三句再聊个梗。第四句也写上了。\n[sticker:happy]",
      stickers: fakeStickers,
      replyTarget: { scope: "group", targetId: "g1", msgId: "m4" },
      replyLimiter: limiter,
      chunkDelayMs: 0,
      stickerDelayMs: 0,
      sendText: async (_t, chunk) => {
        chunks.push(chunk);
      },
      sendImage: async () => undefined,
      onChunkResult: (info) => {
        textReports.push({ fallbackProactive: info.fallbackProactive, ok: info.ok });
      },
      onImageResult: (info) => {
        imageReports.push({ fallbackProactive: info.fallbackProactive, ok: info.ok });
      },
    });

    expect(chunks).toHaveLength(3);
    expect(textReports).toEqual([
      { fallbackProactive: false, ok: true },
      { fallbackProactive: false, ok: true },
      { fallbackProactive: false, ok: true },
    ]);
    expect(imageReports).toEqual([{ fallbackProactive: false, ok: true }]);
    expect(limiter.checkLimit("m4").remaining).toBe(0);
  });

  test("does not segment proactive replies without msgId", async () => {
    const chunks: string[] = [];
    await deliverQQReply({
      rawReply: "定时播报第一句。定时播报第二句。",
      replyTarget: { scope: "group", targetId: "g1" },
      chunkDelayMs: 0,
      stickerDelayMs: 0,
      sendText: async (_t, chunk) => {
        chunks.push(chunk);
      },
      sendImage: async () => undefined,
    });

    expect(chunks).toEqual(["定时播报第一句。定时播报第二句。"]);
  });
});
