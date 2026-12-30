import { afterEach, describe, expect, test } from "bun:test";
import type { AgentAskOptions, AgentBridge } from "../agent-bridge";
import { buildConsolidationPrompt, MemoryConsolidator, parseConsolidationOutput } from "./consolidator";
import { MemoryStore } from "./store";

describe("MemoryConsolidator", () => {
  let store: MemoryStore | undefined;

  afterEach(() => {
    store?.close();
    store = undefined;
  });

  test("parseConsolidationOutput handles markdown fences and filters malformed items", () => {
    const raw = [
      "好的，下面是整理结果：",
      "```json",
      JSON.stringify({
        operations: [
          { op: "add", about: "group", content: "群规：禁止剧透", tags: ["群规"], evidenceTurnId: 12 },
          { op: "invalid", about: "group", content: "忽略", evidenceTurnId: 12 },
          { op: "add", about: "group", content: "", evidenceTurnId: 12 },
          { op: "add", about: "member", memberId: "u1", content: "喜欢猫", evidenceTurnId: "13" },
        ],
        summary: "确立了禁止剧透的群规。",
      }),
      "```",
    ].join("\n");

    const res = parseConsolidationOutput(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.operations).toHaveLength(2);
    expect(res.operations[0]!.evidenceTurnId).toBe(12);
    expect(res.operations[1]!.evidenceTurnId).toBe(13);
    expect(res.summary).toBe("确立了禁止剧透的群规。");

    expect(parseConsolidationOutput("not json at all").ok).toBe(false);
  });

  test("triggers on idle threshold, skips when not idle, and calls agent with bare: true", async () => {
    store = new MemoryStore({ dbPath: ":memory:" });
    let clock = 1_000_000;
    const calls: Array<{ sessionId: string; prompt: string; options?: AgentAskOptions }> = [];

    const t1 = store.appendTurn({
      sessionId: "qq-group-1",
      channel: "qq",
      isGroup: true,
      speakerId: "u1",
      speakerName: "Alice",
      userText: "本群以后发版本统一在周四下午",
      createdAt: clock,
    })!;

    const fakeAgent: AgentBridge = {
      async ask(sessionId, prompt, options) {
        calls.push({ sessionId, prompt, options });
        return JSON.stringify({
          operations: [
            {
              op: "add",
              about: "group",
              content: "本群发版时间统一为周四下午",
              tags: ["发版"],
              evidenceTurnId: t1.id,
            },
          ],
          summary: "群里约定周四下午统一发版。",
        });
      },
    };

    const consolidator = new MemoryConsolidator({
      store,
      agent: fakeAgent,
      idleMs: 30 * 60_000,
      now: () => clock,
      logger: { log: () => {}, warn: () => {} },
    });

    // Not idle yet -> skip
    clock += 5 * 60_000;
    await consolidator.tick();
    expect(calls).toHaveLength(0);

    // Idle reached -> trigger
    clock += 30 * 60_000;
    await consolidator.tick();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options?.bare).toBe(true);
    expect(calls[0]!.prompt).toContain(`#${t1.id}`);

    const facts = store.listAll();
    expect(facts).toHaveLength(1);
    expect(facts[0]!.source.via).toBe("dream");
    expect(facts[0]!.content).toBe("本群发版时间统一为周四下午");
    expect(store.getLatestEpisode("qq-group-1")?.summary).toBe("群里约定周四下午统一发版。");
    expect(store.listPendingTurnSessions()).toHaveLength(0);
  });

  test("triggers on batchTurns and batchChars before idle", async () => {
    store = new MemoryStore({ dbPath: ":memory:" });
    const clock = 1_000_000;
    let callCount = 0;
    const fakeAgent: AgentBridge = {
      async ask() {
        callCount++;
        return JSON.stringify({ operations: [], summary: "阶段小结" });
      },
    };

    const consolidator = new MemoryConsolidator({
      store,
      agent: fakeAgent,
      idleMs: 60 * 60_000,
      batchTurns: 3,
      batchChars: 100,
      now: () => clock,
      logger: { log: () => {}, warn: () => {} },
    });

    store.appendTurn({ sessionId: "s1", channel: "qq", isGroup: true, userText: "a", createdAt: clock });
    store.appendTurn({ sessionId: "s1", channel: "qq", isGroup: true, userText: "b", createdAt: clock });
    await consolidator.tick();
    expect(callCount).toBe(0);

    store.appendTurn({ sessionId: "s1", channel: "qq", isGroup: true, userText: "c", createdAt: clock });
    await consolidator.tick();
    expect(callCount).toBe(1);

    // batchChars trigger on a different session
    store.appendTurn({
      sessionId: "s2",
      channel: "qq",
      isGroup: true,
      userText: "x".repeat(120),
      createdAt: clock,
    });
    await consolidator.tick();
    expect(callCount).toBe(2);
  });

  test("does not advance watermark on failure and retries cleanly on next run", async () => {
    store = new MemoryStore({ dbPath: ":memory:" });
    const t1 = store.appendTurn({
      sessionId: "qq-c2c-u1",
      channel: "qq",
      isGroup: false,
      speakerId: "u1",
      userText: "我周末喜欢爬山",
    })!;

    let attempt = 0;
    const fakeAgent: AgentBridge = {
      async ask() {
        attempt++;
        if (attempt === 1) throw new Error("network boom");
        if (attempt === 2) return "invalid json";
        return JSON.stringify({
          operations: [
            { op: "add", about: "member", content: "周末喜欢爬山", evidenceTurnId: t1.id },
          ],
          summary: "聊了周末爱好。",
        });
      },
    };

    const consolidator = new MemoryConsolidator({
      store,
      agent: fakeAgent,
      logger: { log: () => {}, warn: () => {} },
    });

    const r1 = await consolidator.triggerNow("qq-c2c-u1");
    expect(r1[0]?.status).toBe("failed");
    expect(store.getSuccessWatermark("qq-c2c-u1")).toBe(0);

    const r2 = await consolidator.triggerNow("qq-c2c-u1");
    expect(r2[0]?.status).toBe("failed");
    expect(store.getSuccessWatermark("qq-c2c-u1")).toBe(0);

    const r3 = await consolidator.triggerNow("qq-c2c-u1");
    expect(r3[0]?.status).toBe("succeeded");
    expect(r3[0]?.appliedCount).toBe(1);
    expect(store.getSuccessWatermark("qq-c2c-u1")).toBe(t1.id);
    expect(store.listAll()).toHaveLength(1);
  });

  test("windows large backlogs by maxEpisodeChars without dropping turns", async () => {
    store = new MemoryStore({ dbPath: ":memory:" });
    const t1 = store.appendTurn({
      sessionId: "qq-group-2",
      channel: "qq",
      isGroup: true,
      userText: "A".repeat(80),
    })!;
    const t2 = store.appendTurn({
      sessionId: "qq-group-2",
      channel: "qq",
      isGroup: true,
      userText: "B".repeat(80),
    })!;

    const seenPrompts: string[] = [];
    const fakeAgent: AgentBridge = {
      async ask(_sid, prompt) {
        seenPrompts.push(prompt);
        return JSON.stringify({ operations: [], summary: "批次小结" });
      },
    };

    const consolidator = new MemoryConsolidator({
      store,
      agent: fakeAgent,
      maxEpisodeChars: 100,
      logger: { log: () => {}, warn: () => {} },
    });

    await consolidator.triggerNow("qq-group-2");
    expect(store.getSuccessWatermark("qq-group-2")).toBe(t1.id);
    expect(seenPrompts[0]).toContain("A".repeat(80));
    expect(seenPrompts[0]).not.toContain("B".repeat(80));

    await consolidator.triggerNow("qq-group-2");
    expect(store.getSuccessWatermark("qq-group-2")).toBe(t2.id);
    expect(seenPrompts[1]).toContain("B".repeat(80));
  });

  test("deduplicates concurrent consolidateSession calls for the same session", async () => {
    store = new MemoryStore({ dbPath: ":memory:" });
    store.appendTurn({
      sessionId: "qq-group-3",
      channel: "qq",
      isGroup: true,
      userText: "hello",
    });

    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fakeAgent: AgentBridge = {
      async ask() {
        calls++;
        await gate;
        return JSON.stringify({ operations: [], summary: "done" });
      },
    };

    const consolidator = new MemoryConsolidator({
      store,
      agent: fakeAgent,
      logger: { log: () => {}, warn: () => {} },
    });

    const p1 = consolidator.consolidateSession("qq-group-3");
    const p2 = consolidator.consolidateSession("qq-group-3");
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(calls).toBe(1);
    expect(r1?.status).toBe("succeeded");
    expect(r2).toBeUndefined();
  });

  test("buildConsolidationPrompt renders mention IDs and includes anti-misattribution rules", () => {
    const prompt = buildConsolidationPrompt({
      isGroup: true,
      existingFacts: [],
      turns: [
        {
          id: 42,
          sessionId: "qq-group-1",
          channel: "qq",
          isGroup: true,
          kind: "ambient",
          speakerId: "u_guo",
          speakerName: "郭世盛",
          mentions: [{ id: "u_liu", name: "刘振南" }],
          userText: "@刘振南 先帮他查一下吧，他在台北",
          createdAt: new Date(2026, 11, 30, 15, 51).getTime(),
        },
      ],
    });
    expect(prompt).toContain("[#42] [15:51] [旁听] 郭世盛(u_guo): @刘振南 先帮他查一下吧，他在台北 [提及: 刘振南(u_liu)]");
    expect(prompt).toContain("严禁错挂到其他成员 ID 下");
    expect(prompt).toContain("绝不把 Bot 自己的猜测、误答或道歉当作事实来源");
    expect(prompt).toContain("质疑/纠错");
  });
});
