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

  test("supports hot-chat follow-up window for any speaker, touch, cap with cooldown, and expiry into cold chat", () => {
    let clock = 10_000;
    const gate = new GroupConversationGate({
      windowMs: 60_000,
      maxConsecutiveFollowups: 2,
      ambientCooldownMs: 60_000,
      now: () => clock,
    });

    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "有人吗" }))).toEqual({
      action: "trigger_ambient",
      reason: "ambient_window",
    });

    // Explicit trigger opens group-wide hot-chat window
    gate.activate("g1", false);

    // Media-only message does not consume followup or close window
    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "", isMediaOnly: true }))).toEqual({
      action: "skip",
      reason: "media_only",
    });

    // 1st follow-up from a different member triggers within the active window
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

    // maxConsecutiveFollowups=2 reached -> closes hot window and enters ambient cooldown
    clock += 5_000;
    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "还有一句" }))).toEqual({
      action: "skip",
      reason: "max_consecutive_followups",
    });
    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "再说一句" }))).toEqual({
      action: "skip",
      reason: "ambient_cooldown",
    });

    // Cooldown expires -> cold-chat ambient re-enabled
    clock += 60_000;
    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "晚上吃啥" }))).toEqual({
      action: "trigger_ambient",
      reason: "ambient_window",
    });

    // Hot window expiry falls back to cold-chat ambient
    gate.activate("g1", false);
    clock += 60_001;
    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "还在吗" }))).toEqual({
      action: "trigger_ambient",
      reason: "ambient_window",
    });
  });

  test("filters @other and reply_to_other in both cold and hot chat without closing hot window or pausing", () => {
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

    // Inside active window -> still skipped (does not confuse bot or kill hot window)
    expect(
      gate.evaluateUnmentioned("g1", makeSignal({ senderId: "u2", text: "@Bob 是他", hasMentionOthers: true }))
    ).toEqual({ action: "skip", reason: "mention_others" });
    expect(
      gate.evaluateUnmentioned("g1", makeSignal({ senderId: "u1", text: "怎么不回我", isReplyToOther: true }))
    ).toEqual({ action: "skip", reason: "reply_to_other" });

    // Telling someone else to be quiet does not pause bot or close hot window
    expect(
      gate.evaluateUnmentioned("g1", makeSignal({ senderId: "u1", text: "@Bob 别说话", hasMentionOthers: true }))
    ).toEqual({ action: "skip", reason: "mention_others" });
    expect(
      gate.evaluateUnmentioned("g1", makeSignal({ senderId: "u1", text: "闭嘴", isReplyToOther: true }))
    ).toEqual({ action: "skip", reason: "reply_to_other" });

    // Hot window is still alive for open follow-up text
    expect(
      gate.evaluateUnmentioned("g1", makeSignal({ senderId: "u1", text: "你是徐哥粉丝吗" }))
    ).toEqual({ action: "trigger_followup", reason: "active_window" });
  });

  test("recordAmbient starts ambient cooldown and opens hot-chat window", () => {
    let clock = 10_000;
    const gate = new GroupConversationGate({
      windowMs: 60_000,
      ambientCooldownMs: 90_000,
      now: () => clock,
    });

    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "晚上吃啥" }))).toEqual({
      action: "trigger_ambient",
      reason: "ambient_window",
    });

    gate.recordAmbient("g1");

    // Immediately after ambient reply, open text continues as hot-chat follow-up
    clock += 10_000;
    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "我也想吃火锅" }))).toEqual({
      action: "trigger_followup",
      reason: "active_window",
    });

    // Hot window expires at +60s, but ambient cooldown lasts until +90s
    clock += 50_001;
    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "还有谁去" }))).toEqual({
      action: "skip",
      reason: "ambient_cooldown",
    });

    // After +90s cooldown expires, cold-chat ambient triggers again
    clock += 30_000;
    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "明天周末啦" }))).toEqual({
      action: "trigger_ambient",
      reason: "ambient_window",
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

    // clear drops active window only (returns to cold ambient)
    gate.activate("g1", false);
    gate.clear("g1");
    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "补充" }))).toEqual({
      action: "trigger_ambient",
      reason: "ambient_window",
    });

    // reset clears pause, cooldown, & active state
    gate.recordAmbient("g1");
    gate.reset("g1");
    expect(gate.evaluateUnmentioned("g1", makeSignal({ text: "补充" }))).toEqual({
      action: "trigger_ambient",
      reason: "ambient_window",
    });
  });
});
