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
    } finally {
      store.close();
    }
  });
});
