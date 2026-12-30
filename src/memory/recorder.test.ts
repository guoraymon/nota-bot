import { afterEach, describe, expect, test } from "bun:test";
import type { AgentBridge } from "../agent-bridge";
import { MemoryTurnRecorder } from "./recorder";
import { MemoryStore } from "./store";

describe("MemoryTurnRecorder", () => {
  let store: MemoryStore | undefined;

  afterEach(() => {
    store?.close();
    store = undefined;
  });

  test("records normal chat turns and cleans injected group context and stickers", async () => {
    store = new MemoryStore({ dbPath: ":memory:" });
    const fakeAgent: AgentBridge = {
      async ask() {
        return "好的没问题 [sticker:ok]";
      },
    };

    const recorder = new MemoryTurnRecorder({ store });
    const wrapped = recorder.wrap(fakeAgent);

    const prompt = [
      "[近期群聊背景（以下为刚才未直接触发你的群内发言，仅作上下文参考）]\n- [10:00] Alice: hello",
      "[群成员 Bob]: 帮我记住周五发版",
    ].join("\n\n");

    const reply = await wrapped.ask("qq-group-1", prompt, {
      actor: {
        channel: "qq",
        isGroup: true,
        userId: "u2",
        userName: "Bob",
      },
    });
    expect(reply).toBe("好的没问题 [sticker:ok]");

    const turns = store.listTurnsAfter("qq-group-1", 0);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.kind).toBe("chat");
    expect(turns[0]!.speakerId).toBe("u2");
    expect(turns[0]!.speakerName).toBe("Bob");
    expect(turns[0]!.userText).toBe("[群成员 Bob]: 帮我记住周五发版");
    expect(turns[0]!.botReply).toBe("好的没问题");

    // Skips ephemeral, bare, and commands
    await wrapped.ask("qq-group-1", "临时", { ephemeral: true });
    await wrapped.ask("qq-group-1", "bare", { bare: true });
    await wrapped.ask("qq-group-1", "/new");
    await wrapped.ask("qq-group-1", "/reset");
    await wrapped.ask("qq-group-1", "/cancel");
    await wrapped.ask("qq-group-1", "/id");
    expect(store.listTurnsAfter("qq-group-1", 0)).toHaveLength(1);
  });
});
