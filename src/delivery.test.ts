import { describe, expect, test } from "bun:test";
import { OutboundDeliveryRegistry, formatDeliveryTargetSummary, splitMarkdownChunks } from "./delivery";
import type { DeliveryTarget } from "./scheduler/types";

describe("splitMarkdownChunks", () => {
  test("returns empty for blank input and single chunk when under limit", () => {
    expect(splitMarkdownChunks("   ")).toEqual([]);
    expect(splitMarkdownChunks("hello world", 100)).toEqual(["hello world"]);
  });

  test("splits long markdown by headings without losing content", () => {
    const sectionA = `## Section A\n${"- item A\n".repeat(10)}`;
    const sectionB = `## Section B\n${"- item B\n".repeat(10)}`;
    const full = `${sectionA}\n${sectionB}`;

    const chunks = splitMarkdownChunks(full, 120);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0]).toContain("## Section A");
    expect(chunks[chunks.length - 1]).toContain("## Section B");
    expect(chunks.every((c) => c.length <= 120)).toBe(true);
  });

  test("reopens fenced code block when split inside a fence", () => {
    const codeLines = Array.from({ length: 10 }, (_, i) => `const x${i} = ${i};`).join("\n");
    const text = `\`\`\`ts\n${codeLines}\n\`\`\``;
    const chunks = splitMarkdownChunks(text, 80);

    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of chunks) {
      const fenceCount = (chunk.match(/```/g) ?? []).length;
      expect(fenceCount % 2).toBe(0);
    }
  });
});

describe("OutboundDeliveryRegistry", () => {
  test("routes by channelKey or default and isolates per-target failures", async () => {
    const registry = new OutboundDeliveryRegistry();
    const sent: Array<{ key: string; content: string }> = [];

    registry.register("dingtalk", "main", {
      async send(_target, content) {
        sent.push({ key: "dingtalk:main", content });
      },
    });
    registry.register("qq", "qq-main", {
      async send() {
        throw new Error("quota exceeded");
      },
    });

    const dtGroup: DeliveryTarget = {
      channel: "dingtalk",
      isGroup: true,
      conversationId: "cid_1",
    };
    const dtC2cMissingUser: DeliveryTarget = {
      channel: "dingtalk",
      isGroup: false,
    };
    const qqC2c: DeliveryTarget = {
      channel: "qq",
      channelKey: "qq-main",
      isGroup: false,
      targetId: "openid_1",
    };

    const qqGroup: DeliveryTarget = {
      channel: "qq",
      channelKey: "qq-main",
      isGroup: true,
      targetId: "group_openid_1",
    };

    expect(registry.hasTarget(dtGroup)).toBe(true);
    expect(registry.hasTarget(dtC2cMissingUser)).toBe(false);
    expect(registry.hasTarget(qqC2c)).toBe(true);
    expect(registry.hasTarget(qqGroup)).toBe(true);
    expect(formatDeliveryTargetSummary(qqC2c)).toBe("qq:qq-main c2c:openid_1");
    expect(formatDeliveryTargetSummary(qqGroup)).toBe("qq:qq-main group:group_openid_1");

    const results = await registry.sendAll([dtGroup, qqC2c, qqGroup], "report");
    expect(sent).toEqual([{ key: "dingtalk:main", content: "report" }]);
    expect(results).toHaveLength(3);
    expect(results[0]?.ok).toBe(true);
    expect(results[1]?.ok).toBe(false);
    expect(results[1]?.error).toContain("quota exceeded");
    expect(results[2]?.ok).toBe(false);
    expect(results[2]?.error).toContain("quota exceeded");
  });
});
