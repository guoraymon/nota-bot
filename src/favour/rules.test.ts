import { describe, expect, test } from "bun:test";
import {
  clampDelta,
  clampScore,
  DEFAULT_FAVOUR_OPTIONS,
  extractFavourDirectives,
  levelOf,
  normalizeReason,
  REASON_MAX_LENGTH,
  renderFavourContext,
} from "./rules";

describe("favour rules", () => {
  test("maps score boundaries to expected levels", () => {
    expect(levelOf(-100).name).toBe("厌恶");
    expect(levelOf(-31).name).toBe("厌恶");
    expect(levelOf(-31).cold).toBe(true);

    expect(levelOf(-30).name).toBe("反感");
    expect(levelOf(-6).name).toBe("反感");
    expect(levelOf(-6).cold).toBe(true);

    expect(levelOf(-5).name).toBe("普通");
    expect(levelOf(0).name).toBe("普通");
    expect(levelOf(29).name).toBe("普通");
    expect(levelOf(0).cold).toBe(false);

    expect(levelOf(30).name).toBe("友好");
    expect(levelOf(69).name).toBe("友好");

    expect(levelOf(70).name).toBe("亲密");
    expect(levelOf(100).name).toBe("亲密");
  });

  test("mild sarcasm stays in 普通 while clear insult drops immediately to 反感", () => {
    expect(levelOf(DEFAULT_FAVOUR_OPTIONS.initial - 3).name).toBe("普通");
    expect(levelOf(DEFAULT_FAVOUR_OPTIONS.initial - 8).name).toBe("反感");
  });

  test("clamps deltas and scores to configured bounds", () => {
    expect(clampDelta(10)).toBe(3);
    expect(clampDelta(-25)).toBe(-10);
    expect(clampDelta(2.9)).toBe(2);
    expect(clampDelta(-3.8)).toBe(-3);
    expect(clampDelta(Number.NaN)).toBe(0);

    expect(clampScore(150)).toBe(100);
    expect(clampScore(-150)).toBe(-100);
    expect(clampScore(12.6)).toBe(13);
  });

  test("normalizes and truncates reason", () => {
    expect(normalizeReason("  真诚\n  道歉  ")).toBe("真诚 道歉");
    expect(normalizeReason("a".repeat(REASON_MAX_LENGTH + 20)).length).toBe(REASON_MAX_LENGTH);
  });

  test("renderFavourContext hides exact numeric scores and adds cold hint only when cold", () => {
    const normal = renderFavourContext(levelOf(12));
    expect(normal).toContain("<favour>");
    expect(normal).toContain("普通");
    expect(normal).not.toContain("12");
    expect(normal).not.toContain("冷处理提示");

    const cold = renderFavourContext(levelOf(-15));
    expect(cold).toContain("反感");
    expect(cold).not.toContain("-15");
    expect(cold).toContain("冷处理提示");
    expect(cold).toContain("[skip_reply]");
  });
});

describe("extractFavourDirectives", () => {
  test("parses positive and negative favour tags with reason", () => {
    const pos = extractFavourDirectives("谢谢啦，很高兴帮到你。\n[favour:+2|礼貌致谢]");
    expect(pos.text).toBe("谢谢啦，很高兴帮到你。");
    expect(pos.delta).toBe(2);
    expect(pos.reason).toBe("礼貌致谢");
    expect(pos.skipReply).toBe(false);
    expect(pos.hadFavourTag).toBe(true);

    const neg = extractFavourDirectives("这话不太合适。\n[favour:-8|粗口辱骂]");
    expect(neg.text).toBe("这话不太合适。");
    expect(neg.delta).toBe(-8);
    expect(neg.reason).toBe("粗口辱骂");
    expect(neg.skipReply).toBe(false);
  });

  test("supports full-width punctuation and missing reason", () => {
    const res = extractFavourDirectives("行。\n[favour：-6｜态度恶劣]");
    expect(res.text).toBe("行。");
    expect(res.delta).toBe(-6);
    expect(res.reason).toBe("态度恶劣");

    const noReason = extractFavourDirectives("嗯。\n[favour: 3]");
    expect(noReason.text).toBe("嗯。");
    expect(noReason.delta).toBe(3);
    expect(noReason.reason).toBeUndefined();
  });

  test("strips malformed tags without extracting invalid delta", () => {
    const res = extractFavourDirectives("你好。\n[favour:abc|乱写]\n[favour:1.5]\n[favour:0]");
    expect(res.text).toBe("你好。");
    expect(res.delta).toBeUndefined();
    expect(res.hadFavourTag).toBe(true);
  });

  test("takes first valid tag and strips all occurrences", () => {
    const res = extractFavourDirectives("收到。\n[favour:+2|第一条]\n[favour:-5|第二条]");
    expect(res.text).toBe("收到。");
    expect(res.delta).toBe(2);
    expect(res.reason).toBe("第一条");
  });

  test("parses [skip_reply] combined with [favour:...]", () => {
    const res = extractFavourDirectives("[favour:-9|粗口辱骂]\n[SKIP_REPLY]");
    expect(res.text).toBe("");
    expect(res.delta).toBe(-9);
    expect(res.reason).toBe("粗口辱骂");
    expect(res.skipReply).toBe(true);
  });

  test("does not parse or strip tags inside fenced code blocks", () => {
    const input = [
      "示例写法如下：",
      "```text",
      "[favour:-5|示例]",
      "[skip_reply]",
      "```",
      "[favour:+1|正常说明]",
    ].join("\n");
    const res = extractFavourDirectives(input);
    expect(res.text).toContain("[favour:-5|示例]");
    expect(res.text).toContain("[skip_reply]");
    expect(res.text).not.toContain("[favour:+1|正常说明]");
    expect(res.delta).toBe(1);
    expect(res.reason).toBe("正常说明");
    expect(res.skipReply).toBe(false);
  });
});
