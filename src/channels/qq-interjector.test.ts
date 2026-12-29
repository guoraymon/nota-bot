import { describe, expect, test } from "bun:test";
import {
  GroupConversationGate,
  isPausePhrase,
  matchesTriggerName,
  type GroupMessageSignal,
} from "./qq-interjector";

function makeSignal(overrides: Partial<GroupMessageSignal> = {}): GroupMessageSignal {
  return {
    senderId: "u1",
    text: "你好呀",
    isMediaOnly: false,
    isReplyToOther: false,
    hasMentionOthers: false,
    hasMentionEveryone: false,
    isCommand: false,
    ...overrides,
  };
}

describe("matchesTriggerName", () => {
  test("matches case-insensitively and ignores short or blank aliases", () => {
    expect(matchesTriggerName("小怜帮我看一下", ["小怜", "a", "  "])).toBe("小怜");
    expect(matchesTriggerName("hey NOVA can you check", ["nova"])).toBe("nova");
    expect(matchesTriggerName("a test message", ["a"])).toBeUndefined();
    expect(matchesTriggerName("普通群聊", ["小怜"])).toBeUndefined();
  });
});

describe("GroupConversationGate", () => {
  test("triggers by name unless mentioning others, @all, replying to others, or running a command", () => {
    const gate = new GroupConversationGate({
      triggerNames: ["小怜", "冯小怜"],
      now: () => 1_000,
    });

    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "小怜在吗" }))).toEqual({
      action: "trigger_name",
      matchedName: "小怜",
      reason: "matched_name:小怜",
    });

    expect(
      gate.evaluateUnmentioned("g1", makeSignal({ text: "小怜", hasMentionOthers: true }))
    ).toEqual({ action: "skip", reason: "mention_others" });
    expect(
      gate.evaluateUnmentioned("g1", makeSignal({ text: "小怜", hasMentionEveryone: true }))
    ).toEqual({ action: "skip", reason: "mention_everyone" });
    expect(
      gate.evaluateUnmentioned("g1", makeSignal({ text: "小怜", isReplyToOther: true }))
    ).toEqual({ action: "skip", reason: "reply_to_other" });
    expect(
      gate.evaluateUnmentioned("g1", makeSignal({ text: "/new 小怜", isCommand: true }))
    ).toEqual({ action: "skip", reason: "command_requires_mention" });
  });

  test("supports group-wide active follow-up window for any speaker, touch, cap, and expiry", () => {
    let clock = 10_000;
    const gate = new GroupConversationGate({
      windowMs: 60_000,
      maxConsecutiveFollowups: 2,
      now: () => clock,
    });

    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "有人吗" }))).toEqual({
      action: "skip",
      reason: "no_active_window",
    });

    // Explicit trigger opens group-wide window
    gate.activate("g1", false);

    // Media-only message does not consume followup or close window
    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "", isMediaOnly: true }))).toEqual({
      action: "skip",
      reason: "media_only",
    });

    // 1st follow-up from a different member also triggers within the active window
    clock += 20_000;
    expect(
      gate.evaluateUnmentioned("g1", makeSignal({ senderId: "u2", text: "大胆说" }))
    ).toEqual({
      action: "trigger_followup",
      reason: "active_window",
    });
    gate.activate("g1", true);

    // touch extends expiry without incrementing consecutiveFollowups
    clock += 50_000;
    gate.touch("g1");
    clock += 50_000;
    expect(
      gate.evaluateUnmentioned("g1", makeSignal({ senderId: "u3", text: "我也听着呢" }))
    ).toEqual({
      action: "trigger_followup",
      reason: "active_window",
    });
    gate.activate("g1", true);

    // maxConsecutiveFollowups=2 reached
    clock += 5_000;
    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "还有一句" }))).toEqual({
      action: "skip",
      reason: "max_consecutive_followups",
    });

    // Expiry closes window
    gate.activate("g1", false);
    clock += 60_001;
    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "还在吗" }))).toEqual({
      action: "skip",
      reason: "no_active_window",
    });
  });

  test("allows @other and reply_to_other during active window without pausing bot", () => {
    const gate = new GroupConversationGate({
      triggerNames: ["小怜"],
      windowMs: 60_000,
      now: () => 10_000,
    });

    // Outside active window -> skipped
    expect(
      gate.evaluateUnmentioned("g1", makeSignal({ senderId: "u1", text: "@Bob 是他", hasMentionOthers: true }))
    ).toEqual({ action: "skip", reason: "mention_others" });
    expect(
      gate.evaluateUnmentioned("g1", makeSignal({ senderId: "u1", text: "怎么不回我", isReplyToOther: true }))
    ).toEqual({ action: "skip", reason: "reply_to_other" });

    gate.activate("g1", false);

    // Inside active window -> allowed as follow-up for any member
    expect(
      gate.evaluateUnmentioned("g1", makeSignal({ senderId: "u2", text: "@Bob 是他", hasMentionOthers: true }))
    ).toEqual({ action: "trigger_followup", reason: "active_window" });
    expect(
      gate.evaluateUnmentioned("g1", makeSignal({ senderId: "u1", text: "怎么不回我", isReplyToOther: true }))
    ).toEqual({ action: "trigger_followup", reason: "active_window" });

    // Telling someone else to be quiet does not pause bot
    expect(
      gate.evaluateUnmentioned("g1", makeSignal({ senderId: "u1", text: "@Bob 别说话", hasMentionOthers: true }))
    ).toEqual({ action: "trigger_followup", reason: "active_window" });
    expect(
      gate.evaluateUnmentioned("g1", makeSignal({ senderId: "u1", text: "闭嘴", isReplyToOther: true }))
    ).toEqual({ action: "trigger_followup", reason: "active_window" });
  });

  test("recordSkip closes window after maxConsecutiveSkips and reply resets skip counter", () => {
    const gate = new GroupConversationGate({
      windowMs: 60_000,
      maxConsecutiveSkips: 2,
      now: () => 10_000,
    });

    gate.activate("g1", false);
    expect(gate.recordSkip("g1")).toBe(false);

    // Still open after 1 skip
    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "继续聊" }))).toEqual({
      action: "trigger_followup",
      reason: "active_window",
    });

    // A reply resets consecutiveSkips to 0
    gate.activate("g1", true);
    expect(gate.recordSkip("g1")).toBe(false);
    expect(gate.recordSkip("g1")).toBe(true);

    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "还在吗" }))).toEqual({
      action: "skip",
      reason: "no_active_window",
    });
  });

  test("handles pause phrases, re-engagement by name, clear, and reset", () => {
    let clock = 10_000;
    const gate = new GroupConversationGate({
      triggerNames: ["小怜"],
      windowMs: 60_000,
      pauseDurationMs: 120_000,
      now: () => clock,
    });

    expect(isPausePhrase("先别说话")).toBe(true);
    gate.activate("g1", false);

    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "先别说话" }))).toEqual({
      action: "pause",
      reason: "pause_phrase",
    });

    // Follow-up stays paused
    clock += 10_000;
    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "继续聊" }))).toEqual({
      action: "skip",
      reason: "paused",
    });

    // Calling by name clears pause and wakes bot back up
    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "小怜过来" }))).toEqual({
      action: "trigger_name",
      matchedName: "小怜",
      reason: "matched_name:小怜",
    });

    // clear drops active window only
    gate.activate("g1", false);
    gate.clear("g1");
    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "补充" }))).toEqual({
      action: "skip",
      reason: "no_active_window",
    });

    // reset clears pause & active state
    gate.activate("g1", false);
    gate.reset("g1");
    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "补充" }))).toEqual({
      action: "skip",
      reason: "no_active_window",
    });
  });
});
