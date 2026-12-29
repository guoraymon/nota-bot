import { describe, expect, test } from "bun:test";
import type { GroupHistoryEntry } from "./qq-group-context";
import {
  GroupInterjector,
  isPausePhrase,
  parseInterjectVerdict,
  type InterjectCandidate,
} from "./qq-interjector";

function makeCandidate(
  overrides: Partial<InterjectCandidate<{ id: string }>> = {}
): InterjectCandidate<{ id: string }> {
  const seq = overrides.seq ?? 1;
  return {
    seq,
    messageId: `m${seq}`,
    senderId: "u1",
    senderName: "Alice",
    text: "有人知道怎么配置定时任务吗",
    isMediaOnly: false,
    isReplyToOther: false,
    hasMentionOthers: false,
    hasMentionEveryone: false,
    timestamp: 100_000,
    meta: { id: `m${seq}` },
    ...overrides,
  };
}

describe("parseInterjectVerdict", () => {
  test("parses valid and fenced JSON verdicts", () => {
    const plain = parseInterjectVerdict(
      '{"respond":true,"target":1,"category":"useful","score":0.82,"reason":"公开求助"}',
      2,
      0.65
    );
    expect(plain.respond).toBe(true);
    expect(plain.targetIndex).toBe(1);
    expect(plain.category).toBe("useful");

    const fenced = parseInterjectVerdict(
      '```json\n{"respond":true,"target":2,"category":"chat","score":0.7,"reason":"公共话题"}\n```',
      2,
      0.65
    );
    expect(fenced.respond).toBe(true);
    expect(fenced.targetIndex).toBe(2);
  });

  test("forces respond=false on veto, unknown category, low score, bad index, or invalid JSON", () => {
    expect(
      parseInterjectVerdict(
        '{"respond":true,"target":1,"category":"others_talking","score":0.95,"reason":"x"}',
        2
      ).respond
    ).toBe(false);
    expect(
      parseInterjectVerdict(
        '{"respond":true,"target":1,"category":"custom_unknown","score":0.95,"reason":"x"}',
        2
      ).respond
    ).toBe(false);
    expect(
      parseInterjectVerdict(
        '{"respond":true,"target":1,"category":"chat","score":0.5,"reason":"low"}',
        2,
        0.65
      ).respond
    ).toBe(false);
    expect(
      parseInterjectVerdict(
        '{"respond":true,"target":3,"category":"useful","score":0.9,"reason":"oob"}',
        2
      ).respond
    ).toBe(false);
    expect(parseInterjectVerdict("not json at all", 2).respond).toBe(false);
  });
});

describe("GroupInterjector", () => {
  test("applies zero-cost hard pre-filters before judging", async () => {
    let judgeCalls = 0;
    const decisions: string[] = [];
    const interjector = new GroupInterjector<{ id: string }>({
      judge: async () => {
        judgeCalls++;
        return '{"respond":false,"target":null,"category":"no_value","score":0.1,"reason":"no"}';
      },
      getRecentHistory: () => [],
      getLatestSeq: () => 1,
      onInterject: async () => true,
      onDecision: (info) => decisions.push(`${info.action}:${info.reason}`),
      minTextLength: 4,
    });

    interjector.observe("g1", makeCandidate({ seq: 1, text: "哈哈" }));
    interjector.observe("g1", makeCandidate({ seq: 2, isMediaOnly: true }));
    interjector.observe("g1", makeCandidate({ seq: 3, hasMentionOthers: true }));
    interjector.observe("g1", makeCandidate({ seq: 4, hasMentionEveryone: true }));
    interjector.observe("g1", makeCandidate({ seq: 5, isReplyToOther: true }));

    expect(judgeCalls).toBe(0);
    expect(decisions).toEqual([
      "skip_prefilter:too_short",
      "skip_prefilter:media_only",
      "skip_prefilter:mention_others",
      "skip_prefilter:mention_everyone",
      "skip_prefilter:reply_to_other",
    ]);
    interjector.stop();
  });

  test("batches messages on idle window and triggers interjection once", async () => {
    const seenPrompts: string[] = [];
    const interjected: string[] = [];
    const now = 100_000;

    const interjector = new GroupInterjector<{ id: string }>({
      now: () => now,
      idleMs: 25,
      maxWaitMs: 200,
      cooldownMs: 45_000,
      judge: async (_g, prompt) => {
        seenPrompts.push(prompt);
        return '{"respond":true,"target":2,"category":"useful","score":0.85,"reason":"公开提问"}';
      },
      getRecentHistory: () => [],
      getLatestSeq: () => 2,
      onInterject: async (_g, candidate) => {
        interjected.push(candidate.messageId);
        return true;
      },
    });

    interjector.observe("g1", makeCandidate({ seq: 1, text: "大家晚上好呀", timestamp: now }));
    interjector.observe(
      "g1",
      makeCandidate({ seq: 2, text: "请问谁会配 webhook", timestamp: now })
    );

    await Bun.sleep(60);
    expect(seenPrompts).toHaveLength(1);
    expect(seenPrompts[0]).toContain("[1] Alice: 大家晚上好呀");
    expect(seenPrompts[0]).toContain("[2] Alice: 请问谁会配 webhook");
    expect(interjected).toEqual(["m2"]);
    interjector.stop();
  });

  test("enforces cooldown, maxConsecutive, auto-reset, pause phrase, and explicit trigger reset", async () => {
    let clock = 100_000;
    let latestSeq = 0;
    const recent: GroupHistoryEntry[] = [];
    const interjected: string[] = [];
    const decisions: string[] = [];

    const observe = (c: InterjectCandidate<{ id: string }>) => {
      latestSeq = Math.max(latestSeq, c.seq);
      interjector.observe("g1", c);
    };

    const interjector = new GroupInterjector<{ id: string }>({
      now: () => clock,
      idleMs: 1000,
      cooldownMs: 10_000,
      maxConsecutive: 2,
      consecutiveResetMs: 60_000,
      pauseDurationMs: 120_000,
      judge: async () =>
        '{"respond":true,"target":1,"category":"useful","score":0.9,"reason":"ok"}',
      getRecentHistory: () => recent,
      getLatestSeq: () => latestSeq,
      onInterject: async (_g, candidate) => {
        interjected.push(candidate.messageId);
        recent.push({
          seq: candidate.seq,
          messageId: `bot-${candidate.seq}`,
          senderId: "bot",
          senderName: "你",
          text: "reply",
          timestamp: clock,
          isBot: true,
        });
        return true;
      },
      onDecision: (info) => decisions.push(`${info.action}:${info.reason}`),
    });

    // 1st interject succeeds
    observe(makeCandidate({ seq: 1, timestamp: clock }));
    await interjector.evaluateGroup("g1");
    expect(interjected).toEqual(["m1"]);

    // Within cooldown -> skipped
    clock += 5_000;
    observe(makeCandidate({ seq: 2, timestamp: clock }));
    expect(decisions[decisions.length - 1]).toBe("skip_prefilter:cooldown");

    // After cooldown -> 2nd interject succeeds
    clock += 10_000;
    observe(makeCandidate({ seq: 3, timestamp: clock }));
    await interjector.evaluateGroup("g1");
    expect(interjected).toEqual(["m1", "m3"]);

    // maxConsecutive=2 reached -> skipped
    clock += 15_000;
    observe(makeCandidate({ seq: 4, timestamp: clock }));
    expect(decisions[decisions.length - 1]).toBe("skip_prefilter:max_consecutive");

    // Pause phrase pauses group because bot spoke recently
    expect(isPausePhrase("你先别说话了")).toBe(true);
    observe(makeCandidate({ seq: 5, text: "你先别说话了", timestamp: clock }));
    expect(decisions[decisions.length - 1]).toBe("pause:pause_phrase");

    // Still paused even after consecutiveResetMs
    clock += 70_000;
    observe(makeCandidate({ seq: 6, timestamp: clock }));
    expect(decisions[decisions.length - 1]).toBe("skip_prefilter:paused");

    // Explicit trigger clears pause and consecutive count
    interjector.onExplicitTrigger("g1");
    observe(makeCandidate({ seq: 7, timestamp: clock }));
    await interjector.evaluateGroup("g1");
    expect(interjected).toEqual(["m1", "m3", "m7"]);

    interjector.stop();
  });

  test("discards stale interjection when conversation has moved on", async () => {
    let latestSeq = 1;
    const decisions: string[] = [];
    const interjected: string[] = [];

    const interjector = new GroupInterjector<{ id: string }>({
      now: () => 100_000,
      maxStaleMessages: 3,
      judge: async () => {
        latestSeq = 10; // conversation burst while judge was running
        return '{"respond":true,"target":1,"category":"useful","score":0.9,"reason":"ok"}';
      },
      getRecentHistory: () => [],
      getLatestSeq: () => latestSeq,
      onInterject: async (_g, c) => {
        interjected.push(c.messageId);
        return true;
      },
      onDecision: (info) => decisions.push(info.action),
    });

    interjector.observe("g1", makeCandidate({ seq: 1, timestamp: 100_000 }));
    await interjector.evaluateGroup("g1");

    expect(interjected).toEqual([]);
    expect(decisions).toEqual(["discard_stale"]);
    interjector.stop();
  });
});
