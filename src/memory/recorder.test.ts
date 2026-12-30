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

  test("records async onProgress replies as bot-only chat turns after delivery", async () => {
    store = new MemoryStore({ dbPath: ":memory:" });
    let capturedOnProgress: ((text: string) => void | Promise<void>) | undefined;
    const delivered: string[] = [];

    const fakeAgent: AgentBridge = {
      async ask(_sessionId, _prompt, options) {
        capturedOnProgress = options?.onProgress;
        return "正在查证，稍等一下";
      },
    };

    const recorder = new MemoryTurnRecorder({ store });
    const wrapped = recorder.wrap(fakeAgent);

    const reply = await wrapped.ask("qq-group-2", "[群成员 Alice]: 帮我查天气", {
      actor: {
        channel: "qq",
        isGroup: true,
        userId: "u1",
        userName: "Alice",
      },
      onProgress: async (text) => {
        delivered.push(text);
      },
    });
    expect(reply).toBe("正在查证，稍等一下");
    expect(capturedOnProgress).toBeDefined();

    await capturedOnProgress!("查到了，今天多云 23°C [sticker:sun]");
    expect(delivered).toEqual(["查到了，今天多云 23°C [sticker:sun]"]);

    const turns = store.listTurnsAfter("qq-group-2", 0);
    expect(turns).toHaveLength(2);
    expect(turns[0]!.userText).toBe("[群成员 Alice]: 帮我查天气");
    expect(turns[0]!.botReply).toBe("正在查证，稍等一下");
    expect(turns[1]!.kind).toBe("chat");
    expect(turns[1]!.userText).toBe("");
    expect(turns[1]!.speakerId).toBeUndefined();
    expect(turns[1]!.speakerName).toBeUndefined();
    expect(turns[1]!.botReply).toBe("查到了，今天多云 23°C");
  });

  test("skips empty or sticker-only onProgress payloads and does not wrap skipped calls", async () => {
    store = new MemoryStore({ dbPath: ":memory:" });
    const callbacks: Array<((text: string) => void | Promise<void>) | undefined> = [];
    const delivered: string[] = [];

    const fakeAgent: AgentBridge = {
      async ask(_sessionId, _prompt, options) {
        callbacks.push(options?.onProgress);
        return "ok";
      },
    };

    const recorder = new MemoryTurnRecorder({ store });
    const wrapped = recorder.wrap(fakeAgent);
    const onProgress = async (text: string) => {
      delivered.push(text);
    };

    await wrapped.ask("qq-group-3", "查一下", { onProgress });
    await callbacks[0]!("   [sticker:ok]   ");
    await callbacks[0]!("   ");
    expect(delivered).toEqual(["   [sticker:ok]   ", "   "]);

    // ephemeral / bare / command should pass original onProgress untouched
    await wrapped.ask("qq-group-3", "临时", { ephemeral: true, onProgress });
    await wrapped.ask("qq-group-3", "bare", { bare: true, onProgress });
    await wrapped.ask("qq-group-3", "/new", { onProgress });
    expect(callbacks[1]).toBe(onProgress);
    expect(callbacks[2]).toBe(onProgress);
    expect(callbacks[3]).toBe(onProgress);

    const turns = store.listTurnsAfter("qq-group-3", 0);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.userText).toBe("查一下");
  });

  test("propagates onProgress delivery errors without recording the bot-only turn", async () => {
    store = new MemoryStore({ dbPath: ":memory:" });
    let capturedOnProgress: ((text: string) => void | Promise<void>) | undefined;

    const fakeAgent: AgentBridge = {
      async ask(_sessionId, _prompt, options) {
        capturedOnProgress = options?.onProgress;
        return "稍等";
      },
    };

    const recorder = new MemoryTurnRecorder({ store });
    const wrapped = recorder.wrap(fakeAgent);

    await wrapped.ask("qq-group-4", "查一下", {
      onProgress: async () => {
        throw new Error("send failed");
      },
    });

    await expect(capturedOnProgress!("异步结果")).rejects.toThrow("send failed");
    const turns = store.listTurnsAfter("qq-group-4", 0);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.botReply).toBe("稍等");
  });
});
