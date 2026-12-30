import { describe, expect, it } from "bun:test";
import type { AgentBridge } from "../agent-bridge";
import { MemorySnapshotInjector } from "./injector";
import { MemoryStore } from "./store";

describe("MemorySnapshotInjector", () => {
  it("injects visible memories on first turn only, skips ephemeral, and resets on /new or /reset", async () => {
    const store = new MemoryStore({ dbPath: ":memory:" });
    try {
      store.save({
        actor: { channel: "dingtalk", sessionId: "dingtalk-c2c-u1", isGroup: false, userId: "u1" },
        content: "偏好简短直接的技术答复",
        tags: ["偏好"],
      });

      const received: string[] = [];
      let failNext = false;
      const fakeAgent: AgentBridge = {
        async ask(_sessionId, prompt) {
          received.push(prompt);
          if (failNext) {
            failNext = false;
            throw new Error("transient failure");
          }
          return "ok";
        },
      };

      const injector = new MemorySnapshotInjector({ store });
      const wrapped = injector.wrap(fakeAgent);

      // Failed first turn does not mark session injected so next turn retries.
      failNext = true;
      await expect(
        wrapped.ask("dingtalk-c2c-u1", "第一句", {
          actor: { channel: "dingtalk", isGroup: false, userId: "u1" },
        })
      ).rejects.toThrow("transient failure");
      expect(received[0]).toContain("偏好简短直接的技术答复");

      // Retry succeeds and injects.
      await wrapped.ask("dingtalk-c2c-u1", "第一句重试", {
        actor: { channel: "dingtalk", isGroup: false, userId: "u1" },
      });
      expect(received[1]).toContain("偏好简短直接的技术答复");

      // Second turn does NOT re-inject.
      await wrapped.ask("dingtalk-c2c-u1", "第二句", {
        actor: { channel: "dingtalk", isGroup: false, userId: "u1" },
      });
      expect(received[2]).toBe("第二句");

      // Ephemeral calls never inject.
      await wrapped.ask("dingtalk-c2c-u2", "临时查询", { ephemeral: true });
      expect(received[3]).toBe("临时查询");

      // /new clears session injection state.
      await wrapped.ask("dingtalk-c2c-u1", "/new");
      expect(received[4]).toBe("/new");

      await wrapped.ask("dingtalk-c2c-u1", "重置后首句", {
        actor: { channel: "dingtalk", isGroup: false, userId: "u1" },
      });
      expect(received[5]).toContain("偏好简短直接的技术答复");

      // Episode summary is injected as handover on first turn of a new/reset session only.
      const t1 = store.appendTurn({
        sessionId: "dingtalk-c2c-u1",
        channel: "dingtalk",
        isGroup: false,
        speakerId: "u1",
        userText: "上周讨论了网关超时",
      })!;
      store.applyConsolidation({
        sessionId: "dingtalk-c2c-u1",
        channel: "dingtalk",
        isGroup: false,
        turns: [t1],
        operations: [],
        summary: "上一轮讨论了支付网关超时排查，待补日志。",
      });
      await wrapped.ask("dingtalk-c2c-u1", "/new");
      await wrapped.ask("dingtalk-c2c-u1", "继续", {
        actor: { channel: "dingtalk", isGroup: false, userId: "u1" },
      });
      expect(received[7]).toContain("上一段对话摘要");
      expect(received[7]).toContain("支付网关超时排查");
      await wrapped.ask("dingtalk-c2c-u1", "下一句", {
        actor: { channel: "dingtalk", isGroup: false, userId: "u1" },
      });
      expect(received[8]).toBe("下一句");
    } finally {
      store.close();
    }
  });
});
