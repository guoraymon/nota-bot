import { describe, expect, test } from "bun:test";
import { extractDingTalkInput } from "./dingtalk";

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

  test("keeps /reset, /new, /cancel, and /stop commands clean even when replying", () => {
    for (const cmd of ["/new", "/reset", "/cancel", "/stop"]) {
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
});
