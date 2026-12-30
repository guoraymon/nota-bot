import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deliverDingTalkReply,
  extractDingTalkInput,
  formatDingTalkPrompt,
  resolveDingTalkRawContent,
  splitWebhookMessages,
} from "./dingtalk";
import { StickerLibrary } from "./stickers";

describe("extractDingTalkInput", () => {
  test("extracts plain text message", () => {
    expect(
      extractDingTalkInput({
        msgtype: "text",
        text: { content: "  你好  " },
      })
    ).toEqual({ text: "你好", downloadCodes: [] });
  });

  test("extracts reply to text message with senderNick", () => {
    expect(
      extractDingTalkInput({
        msgtype: "text",
        text: {
          content: "这个怎么改？",
          isReplyMsg: true,
          repliedMsg: {
            msgType: "text",
            senderNick: "张三",
            content: { text: "第一行\n第二行" },
          },
        },
      })
    ).toEqual({
      text: "[引用 张三 的消息]\n> 第一行\n> 第二行\n\n这个怎么改？",
      downloadCodes: [],
    });
  });

  test("extracts reply to picture message", () => {
    expect(
      extractDingTalkInput({
        msgtype: "text",
        text: {
          content: "帮我看看这张图",
          isReplyMsg: true,
          repliedMsg: {
            msgType: "picture",
            content: { downloadCode: "img_code_123" },
          },
        },
      })
    ).toEqual({
      text: "[引用消息]\n> [图片]\n\n帮我看看这张图",
      downloadCodes: ["img_code_123"],
    });
  });

  test("extracts reply to richText message with text and image", () => {
    expect(
      extractDingTalkInput({
        msgtype: "text",
        text: {
          content: "解释一下",
          isReplyMsg: true,
          repliedMsg: {
            msgType: "richText",
            senderNick: "李四",
            content: {
              richText: [
                { text: "报错截图如下" },
                { downloadCode: "rich_img_1" },
              ],
            },
          },
        },
      })
    ).toEqual({
      text: "[引用 李四 的消息]\n> 报错截图如下\n\n解释一下",
      downloadCodes: ["rich_img_1"],
    });
  });

  test("extracts reply to interactiveCard cardContent message", () => {
    expect(
      extractDingTalkInput({
        msgtype: "text",
        text: {
          content: " 测试引用机器人卡片，能看到吗",
          isReplyMsg: true,
          repliedMsg: {
            msgType: "interactiveCard",
            content: {
              cardContent: [
                {
                  elementType: "RICHTEXT",
                  children: [
                    { elementType: "TEXT", value: "H5 预上线配置解析" },
                    { elementType: "TEXT", value: "•" },
                    { elementType: "TEXT", value: "test 仓库同步完成（2026-12-28 09:57 H5配置解析）" },
                    { elementType: "TEXT", value: "•" },
                    { elementType: "TEXT", value: "common 仓库同步完成（2026-12-28 16:38 关闭幽林）" },
                  ],
                },
              ],
            },
          },
        },
      })
    ).toEqual({
      text: [
        "[引用消息]",
        "> H5 预上线配置解析",
        "> • test 仓库同步完成（2026-12-28 09:57 H5配置解析）",
        "> • common 仓库同步完成（2026-12-28 16:38 关闭幽林）",
        "",
        "测试引用机器人卡片，能看到吗",
      ].join("\n"),
      downloadCodes: [],
    });
  });

  test("extracts reply from content.content and markdown object fallbacks", () => {
    expect(
      extractDingTalkInput({
        msgtype: "text",
        text: {
          content: "帮我看下",
          isReplyMsg: true,
          repliedMsg: {
            msgType: "text",
            senderNick: "王五",
            content: { content: "正文在 content.content" },
          },
        },
      })
    ).toEqual({
      text: "[引用 王五 的消息]\n> 正文在 content.content\n\n帮我看下",
      downloadCodes: [],
    });

    expect(
      extractDingTalkInput({
        msgtype: "text",
        text: {
          content: "什么意思",
          isReplyMsg: true,
          repliedMsg: {
            msgType: "markdown",
            content: { markdown: { title: "通知标题", text: "第一段\n第二段" } },
          },
        },
      })
    ).toEqual({
      text: "[引用消息]\n> 通知标题\n> 第一段\n> 第二段\n\n什么意思",
      downloadCodes: [],
    });
  });

  test("extracts quoted message when replying with only @-mention (whitespace content)", () => {
    expect(
      extractDingTalkInput({
        msgtype: "text",
        text: {
          content: " ",
          isReplyMsg: true,
          repliedMsg: {
            msgType: "interactiveCard",
            content: {
              cardContent: [
                {
                  elementType: "RICHTEXT",
                  children: [
                    { elementType: "TEXT", value: "H5 预上线配置解析" },
                    { elementType: "TEXT", value: "•" },
                    { elementType: "TEXT", value: "ready 配置文件无变更，无需提交" },
                  ],
                },
              ],
            },
          },
        },
      })
    ).toEqual({
      text: "[引用消息]\n> H5 预上线配置解析\n> • ready 配置文件无变更，无需提交",
      downloadCodes: [],
    });

    expect(
      extractDingTalkInput({
        msgtype: "text",
        text: { content: "   " },
      })
    ).toBeUndefined();
  });

  test("keeps /reset, /new, /cancel, /stop, and /id commands clean even when replying", () => {
    for (const cmd of ["/new", "/reset", "/cancel", "/stop", "/id"]) {
      expect(
        extractDingTalkInput({
          msgtype: "text",
          text: {
            content: cmd,
            isReplyMsg: true,
            repliedMsg: {
              msgType: "text",
              senderNick: "张三",
              content: { text: "旧消息" },
            },
          },
        })
      ).toEqual({ text: cmd, downloadCodes: [] });
    }
  });

  test("accepts bare @-mention in group chat for text and richText", () => {
    expect(
      extractDingTalkInput({
        conversationType: "2",
        isInAtList: true,
        msgtype: "text",
        text: { content: " " },
      })
    ).toEqual({ text: "", downloadCodes: [] });

    expect(
      extractDingTalkInput({
        conversationType: "2",
        msgtype: "text",
        text: { content: "" },
      })
    ).toEqual({ text: "", downloadCodes: [] });

    expect(
      extractDingTalkInput({
        conversationType: "2",
        isInAtList: true,
        msgtype: "richText",
        content: { richText: [{ text: " " }] },
      })
    ).toEqual({ text: "", downloadCodes: [] });
  });

  test("ignores empty text when not a group @-mention", () => {
    expect(
      extractDingTalkInput({
        conversationType: "2",
        isInAtList: false,
        msgtype: "text",
        text: { content: " " },
      })
    ).toBeUndefined();

    expect(
      extractDingTalkInput({
        conversationType: "1",
        msgtype: "text",
        text: { content: "   " },
      })
    ).toBeUndefined();
  });
});

describe("formatDingTalkPrompt", () => {
  test("prepends group name and sender name for group messages", () => {
    expect(
      formatDingTalkPrompt("帮我查一下配置", {
        isGroup: true,
        senderName: "张三",
        groupName: "项目研发群",
      })
    ).toBe("[群聊 项目研发群] [群成员 张三]: 帮我查一下配置");
  });

  test("falls back to sender-only prefix when groupName is missing or blank", () => {
    expect(
      formatDingTalkPrompt("你好", {
        isGroup: true,
        senderName: "张三",
      })
    ).toBe("[群成员 张三]: 你好");

    expect(
      formatDingTalkPrompt("你好", {
        isGroup: true,
        senderName: "张三",
        groupName: "   ",
      })
    ).toBe("[群成员 张三]: 你好");

    expect(
      formatDingTalkPrompt("你好", {
        isGroup: true,
        senderName: "张三",
        groupName: "  测试群  ",
      })
    ).toBe("[群聊 测试群] [群成员 张三]: 你好");
  });

  test("returns raw content unchanged for private chat even if groupName is passed", () => {
    expect(
      formatDingTalkPrompt("私聊消息", {
        isGroup: false,
        senderName: "张三",
        groupName: "项目研发群",
      })
    ).toBe("私聊消息");
  });

  test("keeps passthrough commands clean in group chat", () => {
    for (const cmd of ["/new", "/reset", "/cancel", "/stop", "/id"]) {
      expect(
        formatDingTalkPrompt(cmd, {
          isGroup: true,
          senderName: "张三",
          groupName: "项目研发群",
          isOwner: true,
        })
      ).toBe(cmd);
    }
  });

  test("marks owner messages with [作者] tag while leaving commands clean", () => {
    expect(
      formatDingTalkPrompt("帮我查一下配置", {
        isGroup: true,
        senderName: "张三",
        groupName: "项目研发群",
        isOwner: true,
      })
    ).toBe("[群聊 项目研发群] [群成员 张三] [作者]: 帮我查一下配置");
    expect(
      formatDingTalkPrompt("私聊消息", {
        isGroup: false,
        senderName: "张三",
        isOwner: true,
      })
    ).toBe("[作者]: 私聊消息");
  });

  test("prepends local timestamp prefix when now is passed while leaving commands clean", () => {
    const now = new Date("2026-12-30T07:38:45.000Z");
    expect(
      formatDingTalkPrompt("明天提醒我", {
        isGroup: false,
        senderName: "张三",
        now,
        timeZone: "Asia/Shanghai",
      })
    ).toBe("[2026-12-30 周三 15:38] 明天提醒我");
    expect(
      formatDingTalkPrompt("明天提醒我", {
        isGroup: false,
        senderName: "张三",
        isOwner: true,
        now,
        timeZone: "Asia/Shanghai",
      })
    ).toBe("[2026-12-30 周三 15:38] [作者]: 明天提醒我");
    expect(
      formatDingTalkPrompt("查一下", {
        isGroup: true,
        senderName: "张三",
        groupName: "项目研发群",
        now,
        timeZone: "Asia/Shanghai",
      })
    ).toBe("[2026-12-30 周三 15:38] [群聊 项目研发群] [群成员 张三]: 查一下");
    expect(
      formatDingTalkPrompt("/new", {
        isGroup: true,
        senderName: "张三",
        groupName: "项目研发群",
        now,
        timeZone: "Asia/Shanghai",
      })
    ).toBe("/new");
  });
});

describe("resolveDingTalkRawContent", () => {
  test("returns text as-is when present", () => {
    expect(resolveDingTalkRawContent({ text: "你好", downloadCodes: [] })).toBe("你好");
  });

  test("uses image fallback when text is empty and downloadCodes are present", () => {
    expect(resolveDingTalkRawContent({ text: "", downloadCodes: ["code_1"] })).toBe(
      "请查看这张图片并回复我。"
    );
  });

  test("uses bare @-mention fallback when text and downloadCodes are empty", () => {
    expect(resolveDingTalkRawContent({ text: "", downloadCodes: [] })).toBe(
      "（仅 @ 了你，没有附带文字内容）"
    );
  });

  test("extracts video messages, video files, quoted videos, and caps merged batches", () => {
    expect(
      extractDingTalkInput({
        msgtype: "video",
        content: { downloadCode: "vid_1", videoType: "mp4", duration: 12 },
      })
    ).toEqual({
      text: "",
      downloadCodes: [],
      videoDownloadCodes: ["vid_1"],
    });

    expect(
      extractDingTalkInput({
        msgtype: "file",
        content: { downloadCode: "file_vid", fileName: "repro.MP4" },
      })
    ).toEqual({
      text: "",
      downloadCodes: [],
      videoDownloadCodes: ["file_vid"],
    });

    expect(
      extractDingTalkInput({
        msgtype: "file",
        content: { downloadCode: "file_pdf", fileName: "report.pdf" },
      })
    ).toBeUndefined();

    expect(
      extractDingTalkInput({
        msgtype: "text",
        text: {
          content: "看下这个bug录屏",
          isReplyMsg: true,
          repliedMsg: {
            msgType: "video",
            senderNick: "王五",
            content: { downloadCode: "q_vid_1" },
          },
        },
      })
    ).toEqual({
      text: "[引用 王五 的消息]\n> [视频]\n\n看下这个bug录屏",
      downloadCodes: [],
      videoDownloadCodes: ["q_vid_1"],
    });

    expect(
      resolveDingTalkRawContent({ text: "", downloadCodes: [], videoDownloadCodes: ["vid_1"] })
    ).toBe("请查看这个视频并回复我。");
  });
});

describe("splitWebhookMessages", () => {
  test("preserves short chat bubbles and splits oversized markdown", () => {
    expect(splitWebhookMessages("好呀\n\n我马上帮你查")).toEqual(["好呀", "我马上帮你查"]);

    const section = "## 风险点\n" + "内容行\n".repeat(120);
    const longMd = `${section}\n${section}\n${section}`;
    const chunks = splitWebhookMessages(longMd, 500);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(500);
    }
  });

  test("splits sentences, trims trailing periods, keeps expressive punctuation and block markdown", () => {
    expect(splitWebhookMessages("哇，真不错！我这就帮你看看。")).toEqual([
      "哇，真不错！",
      "我这就帮你看看",
    ]);
    expect(splitWebhookMessages("今天好热啊？")).toEqual(["今天好热啊？"]);
    expect(splitWebhookMessages("## 结论\n第一句。\n第二句。")).toEqual([
      "## 结论\n第一句。\n第二句。",
    ]);
  });
});

describe("deliverDingTalkReply", () => {
  test("sends text via webhook and sticker separately on success", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nota-dt-sticker-"));
    try {
      writeFileSync(join(dir, "ok.png"), "fake-png");
      const stickers = new StickerLibrary(dir);
      const calls: string[] = [];
      await deliverDingTalkReply({
        rawReply: "收到啦\n[sticker:ok]",
        stickers,
        stickerDelayMs: 0,
        sendWebhook: async (text) => {
          calls.push(`webhook:${text}`);
        },
        sendSticker: async (_path, name) => {
          calls.push(`sticker:${name}`);
        },
        sendProactive: async () => {
          calls.push("proactive");
        },
        deliveryTarget: {
          channel: "dingtalk",
          isGroup: true,
          conversationId: "cid_1",
        },
      });
      expect(calls).toEqual(["webhook:收到啦", "sticker:ok"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("falls back to sendProactive with rawReply when webhook fails without duplicating sticker", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nota-dt-sticker-"));
    try {
      writeFileSync(join(dir, "ok.png"), "fake-png");
      const stickers = new StickerLibrary(dir);
      const calls: string[] = [];
      await deliverDingTalkReply({
        rawReply: "审查报告正文\n[sticker:ok]",
        stickers,
        stickerDelayMs: 0,
        sendWebhook: async () => {
          throw new Error("webhook expired");
        },
        sendSticker: async () => {
          calls.push("sticker");
        },
        sendProactive: async (_target, content) => {
          calls.push(`proactive:${content}`);
        },
        deliveryTarget: {
          channel: "dingtalk",
          isGroup: true,
          conversationId: "cid_1",
        },
      });
      expect(calls).toEqual(["proactive:审查报告正文\n[sticker:ok]"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rethrows webhook error when no deliveryTarget fallback is available", async () => {
    let caught: unknown;
    try {
      await deliverDingTalkReply({
        rawReply: "hello",
        sendWebhook: async () => {
          throw new Error("webhook down");
        },
        sendSticker: async () => {},
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("webhook down");
  });
});
