import { describe, expect, test } from "bun:test";
import { computeTypingDelayMs, segmentChatReply } from "./reply-segment";

describe("segmentChatReply", () => {
  test("returns empty array for empty or whitespace input", () => {
    expect(segmentChatReply("")).toEqual([]);
    expect(segmentChatReply("   \n\t  ")).toEqual([]);
  });

  test("strips trailing periods/commas/semicolons while preserving expressive punctuation and URLs", () => {
    expect(segmentChatReply("好呀，我知道了。")).toEqual(["好呀，我知道了"]);
    expect(segmentChatReply("Done.")).toEqual(["Done"]);
    expect(segmentChatReply("太棒啦！")).toEqual(["太棒啦！"]);
    expect(segmentChatReply("真的吗？")).toEqual(["真的吗？"]);
    expect(segmentChatReply("好嘛～")).toEqual(["好嘛～"]);
    expect(segmentChatReply("让我想想……")).toEqual(["让我想想……"]);
    expect(segmentChatReply("wait...")).toEqual(["wait..."]);
    expect(segmentChatReply("看这里 https://example.com/a.html")).toEqual([
      "看这里 https://example.com/a.html",
    ]);
  });

  test("splits multi-sentence short replies into chat bubbles", () => {
    const reply = "哇，连看视频带配表情包都学会啦！\n\n有我六七分神韵了。就是说话稍微有点像在总结亮点。";
    expect(segmentChatReply(reply)).toEqual([
      "哇，连看视频带配表情包都学会啦！",
      "有我六七分神韵了",
      "就是说话稍微有点像在总结亮点",
    ]);
  });

  test("protects URLs, inline code, and paired quotes/brackets from mid-span splits", () => {
    expect(segmentChatReply("点 https://example.com/a?x=1!y=2 看看。")).toEqual([
      "点 https://example.com/a?x=1!y=2 看看",
    ]);
    expect(segmentChatReply("这个字段叫 `foo!bar` 别写错。")).toEqual([
      "这个字段叫 `foo!bar` 别写错",
    ]);
    expect(segmentChatReply("他说“一句。两句。”然后笑了。")).toEqual([
      "他说“一句。两句。”然后笑了",
    ]);
    expect(segmentChatReply("这个设定（说明！不拆）挺有趣的。")).toEqual([
      "这个设定（说明！不拆）挺有趣的",
    ]);
    expect(segmentChatReply("别急，先把这个做完（真的！等下再看）。等下再慢慢聊吧")).toEqual([
      "别急，先把这个做完（真的！等下再看）",
      "等下再慢慢聊吧",
    ]);
  });

  test("caps bubble count at maxSegments and preserves separators when merging overflow", () => {
    const text = "第一句挺长的呢。第二句也挺长的。\n第三句继续说着。\n\n第四句还有不少。\n\n第五句被合并进来。";
    expect(segmentChatReply(text, { maxSegments: 3 })).toEqual([
      "第一句挺长的呢",
      "第二句也挺长的",
      "第三句继续说着。\n\n第四句还有不少。\n\n第五句被合并进来",
    ]);
  });

  test("merges short trailing bubble into previous one while keeping short opening bubble", () => {
    expect(segmentChatReply("好呀\n\n我马上帮你查")).toEqual(["好呀", "我马上帮你查"]);
    expect(segmentChatReply("这段视频真的挺有意思的。笑死")).toEqual([
      "这段视频真的挺有意思的。笑死",
    ]);
  });

  test("supports <!-- nosplit --> escape hatch", () => {
    expect(segmentChatReply("<!-- nosplit -->第一句挺长的呢。第二句也挺长的。")).toEqual([
      "第一句挺长的呢。第二句也挺长的",
    ]);
    expect(segmentChatReply("<!-- nosplit -->## 标题\n- 第一条。")).toEqual([
      "## 标题\n- 第一条。",
    ]);
    expect(segmentChatReply("<!-- nosplit -->   ")).toEqual([]);
  });

  test("leaves replies over maxLength or containing block markdown untouched", () => {
    const longReply = "一句话很长。".repeat(60);
    expect(segmentChatReply(longReply)).toEqual([longReply.trim()]);

    const heading = "## 结论\n问题已经定位了。";
    expect(segmentChatReply(heading)).toEqual([heading]);

    const list = "- 第一项。\n- 第二项。";
    expect(segmentChatReply(list)).toEqual([list]);

    const fence = "```ts\nconst a = 1;\n```";
    expect(segmentChatReply(fence)).toEqual([fence]);

    const table = "| a | b |\n| - | - |";
    expect(segmentChatReply(table)).toEqual([table]);

    const quote = "> 引用一句话。";
    expect(segmentChatReply(quote)).toEqual([quote]);
  });
});

describe("computeTypingDelayMs", () => {
  test("scales linearly with char count and respects bounds", () => {
    expect(computeTypingDelayMs("", () => 0)).toBe(560);
    expect(computeTypingDelayMs("", () => 0.5)).toBe(700);
    expect(computeTypingDelayMs("", () => 1)).toBe(840);
    expect(computeTypingDelayMs("一二三四五六七八九十", () => 0.5)).toBe(2000);
    expect(computeTypingDelayMs("长".repeat(50), () => 0.5)).toBe(3000);
    expect(computeTypingDelayMs("长".repeat(50), () => 1)).toBe(3600);
  });
});
