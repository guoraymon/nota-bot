import { afterEach, describe, expect, test } from "bun:test";
import type { AgentAskOptions, AgentBridge } from "../agent-bridge";
import { FavourMiddleware } from "./middleware";
import { FavourStore } from "./store";

describe("FavourMiddleware", () => {
  let store: FavourStore | undefined;

  afterEach(() => {
    store?.close();
    store = undefined;
  });

  function createSpyAgent(replies: string[]): {
    agent: AgentBridge;
    calls: Array<{ sessionId: string; prompt: string; options?: AgentAskOptions }>;
  } {
    const calls: Array<{ sessionId: string; prompt: string; options?: AgentAskOptions }> = [];
    let idx = 0;
    const agent: AgentBridge = {
      async ask(sessionId, prompt, options) {
        calls.push({ sessionId, prompt, options });
        const reply = replies[idx++] ?? "ok";
        return reply;
      },
    };
    return { agent, calls };
  }

  test("injects <favour> on first turn, dedups same level, re-injects on level change", async () => {
    store = new FavourStore({ dbPath: ":memory:" });
    const logs: string[] = [];
    const middleware = new FavourMiddleware({ store, logger: { log: (m) => logs.push(m) } });
    const spy = createSpyAgent([
      "你好呀。",
      "收到。",
      "这话不太合适。\n[favour:-8|粗口辱骂]",
      "有事直说。",
      "嗯。",
    ]);
    const wrapped = middleware.wrap(spy.agent);
    const actor = { channel: "dingtalk" as const, isGroup: true, userId: "u1", userName: "小明" };

    // Turn 1: first encounter -> injected (普通)
    await wrapped.ask("s1", "hello", { actor });
    expect(spy.calls[0]?.prompt).toContain("<favour>");
    expect(spy.calls[0]?.prompt).toContain("普通");

    // Turn 2: unchanged non-cold level -> NOT re-injected
    await wrapped.ask("s1", "hi again", { actor });
    expect(spy.calls[1]?.prompt).toBe("hi again");

    // Turn 3: drops score from 0 to -8 (into 反感), tag stripped from reply
    const reply3 = await wrapped.ask("s1", "bad word", { actor });
    expect(reply3).toBe("这话不太合适。");
    expect(store.get({ channel: "dingtalk", userId: "u1" }).score).toBe(-8);
    expect(logs.some((l) => l.includes("0 -> -8"))).toBe(true);

    // Turn 4: now in cold level (反感) -> injected
    await wrapped.ask("s1", "continue", { actor });
    expect(spy.calls[3]?.prompt).toContain("<favour>");
    expect(spy.calls[3]?.prompt).toContain("反感");
    expect(spy.calls[3]?.prompt).not.toContain("-8");

    // Turn 5: still cold -> injected every turn
    await wrapped.ask("s1", "still here", { actor });
    expect(spy.calls[4]?.prompt).toContain("<favour>");
    expect(spy.calls[4]?.prompt).toContain("反感");
  });

  test("returns empty string on [skip_reply] while still persisting [favour:...]", async () => {
    store = new FavourStore({ dbPath: ":memory:" });
    const middleware = new FavourMiddleware({ store, logger: { log: () => {} } });
    const spy = createSpyAgent(["[favour:-9|辱骂]\n[skip_reply]"]);
    const wrapped = middleware.wrap(spy.agent);

    const reply = await wrapped.ask("s1", "辱骂内容", {
      actor: { channel: "qq", isGroup: true, userId: "u2", userName: "张三" },
    });
    expect(reply).toBe("");
    expect(store.get({ channel: "qq", userId: "u2" }).score).toBe(-9);
  });

  test("clears dedup cache on /new and /reset", async () => {
    store = new FavourStore({ dbPath: ":memory:" });
    const middleware = new FavourMiddleware({ store, logger: { log: () => {} } });
    const spy = createSpyAgent(["hi", "reset done", "hi again"]);
    const wrapped = middleware.wrap(spy.agent);
    const actor = { channel: "dingtalk" as const, isGroup: false, userId: "u3" };

    await wrapped.ask("s1", "first", { actor });
    expect(spy.calls[0]?.prompt).toContain("<favour>");

    await wrapped.ask("s1", "/reset", { actor });
    expect(spy.calls[1]?.prompt).toBe("/reset");

    await wrapped.ask("s1", "after reset", { actor });
    expect(spy.calls[2]?.prompt).toContain("<favour>");
  });

  test("passes through ephemeral, bare, /cancel, and actorless calls untouched", async () => {
    store = new FavourStore({ dbPath: ":memory:" });
    const middleware = new FavourMiddleware({ store, logger: { log: () => {} } });
    const spy = createSpyAgent(["[favour:-5|ignored]", "bare", "cancel", "no actor"]);
    const wrapped = middleware.wrap(spy.agent);
    const actor = { channel: "dingtalk" as const, isGroup: true, userId: "u4" };

    const r1 = await wrapped.ask("s1", "eph", { actor, ephemeral: true });
    expect(r1).toBe("[favour:-5|ignored]");
    expect(spy.calls[0]?.prompt).toBe("eph");

    await wrapped.ask("s1", "bare", { actor, bare: true });
    expect(spy.calls[1]?.prompt).toBe("bare");

    await wrapped.ask("s1", "/cancel", { actor });
    expect(spy.calls[2]?.prompt).toBe("/cancel");

    await wrapped.ask("s1", "no actor");
    expect(spy.calls[3]?.prompt).toBe("no actor");

    expect(store.has({ channel: "dingtalk", userId: "u4" })).toBe(false);
  });

  test("enforces turnId deduplication when same turnId is replayed", async () => {
    store = new FavourStore({ dbPath: ":memory:" });
    const middleware = new FavourMiddleware({ store, logger: { log: () => {} } });
    const spy = createSpyAgent(["a\n[favour:+2|好]", "b\n[favour:+2|重复]"]);
    const wrapped = middleware.wrap(spy.agent);
    const actor = { channel: "dingtalk" as const, isGroup: true, userId: "u5" };

    await wrapped.ask("s1", "m1", { actor, turnId: "fixed-turn-1" });
    await wrapped.ask("s1", "m2", { actor, turnId: "fixed-turn-1" });

    expect(store.get({ channel: "dingtalk", userId: "u5" }).score).toBe(2);
  });
});
