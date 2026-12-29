import { describe, expect, test } from "bun:test";
import { GroupContextBuffer } from "./qq-group-context";

describe("GroupContextBuffer", () => {
  test("records, deduplicates, filters commands, and truncates long entries", () => {
    const buf = new GroupContextBuffer({ maxEntryChars: 30 });

    expect(
      buf.record("g1", {
        messageId: "c1",
        senderId: "u1",
        senderName: "Alice",
        text: "/new",
      })
    ).toBeUndefined();
    expect(
      buf.record("g1", {
        messageId: "c2",
        senderId: "u1",
        senderName: "Alice",
        text: "   ",
      })
    ).toBeUndefined();

    const first = buf.record("g1", {
      messageId: "m1",
      senderId: "u1",
      senderName: "Alice",
      text: "hello    world   ".repeat(5),
      timestamp: Date.parse("2026-12-29T10:00:00Z"),
    });
    const dup = buf.record("g1", {
      messageId: "m1",
      senderId: "u1",
      senderName: "Alice",
      text: "changed",
    });

    expect(first).toBeDefined();
    expect(dup?.seq).toBe(first?.seq);
    expect(first!.text.length).toBeLessThanOrEqual(30);
    expect(first!.text.endsWith("…")).toBe(true);
    expect(buf.getLatestSeq("g1")).toBe(1);
  });

  test("consumes unread context incrementally and excludes current batch ids", () => {
    const buf = new GroupContextBuffer();
    buf.record("g1", { messageId: "m1", senderId: "u1", senderName: "Alice", text: "今天好冷" });
    buf.record("g1", { messageId: "m2", senderId: "u2", senderName: "Bob", text: "确实降温了" });
    buf.record("g1", { messageId: "m3", senderId: "u1", senderName: "Alice", text: "晚上吃火锅吗" });

    const block = buf.consumeUnreadContext("g1", new Set(["m3"]));
    expect(block).toContain("Alice: 今天好冷");
    expect(block).toContain("Bob: 确实降温了");
    expect(block).not.toContain("晚上吃火锅吗");

    // Second consume returns undefined until new messages arrive.
    expect(buf.consumeUnreadContext("g1")).toBeUndefined();

    buf.record("g1", { messageId: "m4", senderId: "u2", senderName: "Bob", text: "走起" });
    const nextBlock = buf.consumeUnreadContext("g1");
    expect(nextBlock).toContain("Bob: 走起");
    expect(nextBlock).not.toContain("今天好冷");
  });

  test("recordBotReply stays visible for judge without re-injecting into main session", () => {
    const buf = new GroupContextBuffer();
    buf.record("g1", { messageId: "m1", senderId: "u1", senderName: "Alice", text: "在吗" });
    buf.consumeUnreadContext("g1");
    buf.recordBotReply("g1", "在的，有什么事？");

    expect(buf.consumeUnreadContext("g1")).toBeUndefined();
    const recent = buf.getRecentForJudge("g1", 5);
    expect(recent).toHaveLength(2);
    expect(recent[1]?.isBot).toBe(true);
    expect(recent[1]?.text).toBe("在的，有什么事？");
  });

  test("enforces maxBlockChars by keeping newest lines and reset clears pre-reset chatter", () => {
    const buf = new GroupContextBuffer({ maxBlockChars: 120 });
    for (let i = 1; i <= 10; i++) {
      buf.record("g1", {
        messageId: `m${i}`,
        senderId: `u${i}`,
        senderName: `User${i}`,
        text: `这是第 ${i} 条测试消息，长度足够长用来触发截断`,
      });
    }
    const block = buf.consumeUnreadContext("g1");
    expect(block).toBeDefined();
    expect(block!.length).toBeLessThanOrEqual(120);
    expect(block).toContain("User10");
    expect(block).not.toContain("User1:");

    buf.record("g1", { messageId: "m11", senderId: "u1", senderName: "Alice", text: "重置前" });
    buf.reset("g1");
    expect(buf.consumeUnreadContext("g1")).toBeUndefined();
    expect(buf.getRecentForJudge("g1", 10)).toEqual([]);
  });

  test("consumeUnread collects deduplicated imageUrls in order and drops images from truncated entries", () => {
    const buf = new GroupContextBuffer({ maxBlockChars: 130 });

    buf.record("g1", {
      messageId: "m1",
      senderId: "u1",
      senderName: "Alice",
      text: "这是一条较长的旧消息，用来确保会被 maxBlockChars 截断掉 [图片]",
      imageUrls: ["https://cdn.example.com/old.png"],
    });
    buf.record("g1", {
      messageId: "m2",
      senderId: "u2",
      senderName: "Bob",
      text: "新图1 [图片]",
      imageUrls: ["https://cdn.example.com/1.png", "https://cdn.example.com/1.png", "  "],
    });
    buf.record("g1", {
      messageId: "m3",
      senderId: "u1",
      senderName: "Alice",
      text: "新图2 [图片]",
      imageUrls: ["https://cdn.example.com/1.png", "https://cdn.example.com/2.png"],
    });
    buf.record("g1", {
      messageId: "m4",
      senderId: "u1",
      senderName: "Alice",
      text: "当前批次 [图片]",
      imageUrls: ["https://cdn.example.com/current.png"],
    });

    const unread = buf.consumeUnread("g1", new Set(["m4"]));
    expect(unread.context).toContain("Bob: 新图1 [图片]");
    expect(unread.context).toContain("Alice: 新图2 [图片]");
    expect(unread.context).not.toContain("Alice: 这是一条较长的旧消息");
    expect(unread.context).not.toContain("当前批次");
    expect(unread.imageUrls).toEqual([
      "https://cdn.example.com/1.png",
      "https://cdn.example.com/2.png",
    ]);

    expect(buf.consumeUnread("g1")).toEqual({ context: undefined, imageUrls: [] });
  });
});
