import { afterEach, describe, expect, test } from "bun:test";
import { FavourStore } from "./store";

describe("FavourStore", () => {
  let store: FavourStore | undefined;

  afterEach(() => {
    store?.close();
    store = undefined;
  });

  test("returns default record before ensure and persists displayName on ensure", () => {
    store = new FavourStore({ dbPath: ":memory:" });
    const missing = store.get({ channel: "dingtalk", userId: "u1" });
    expect(missing.score).toBe(0);
    expect(missing.displayName).toBe("");
    expect(store.has({ channel: "dingtalk", userId: "u1" })).toBe(false);

    const created = store.ensure({ channel: "dingtalk", userId: "u1" }, "张三", 1000);
    expect(created.score).toBe(0);
    expect(created.displayName).toBe("张三");
    expect(store.has({ channel: "dingtalk", userId: "u1" })).toBe(true);

    const updated = store.ensure({ channel: "dingtalk", userId: "u1" }, "李四", 2000);
    expect(updated.displayName).toBe("李四");
    expect(updated.updatedAt).toBe(2000);
  });

  test("applies turn deltas with clamping, dedup per turnId, and audit logs", () => {
    store = new FavourStore({ dbPath: ":memory:" });
    const key = { channel: "dingtalk" as const, userId: "u2" };

    const first = store.applyTurn(key, {
      delta: -20, // clamped to -10
      reason: "粗口辱骂",
      turnId: "t1",
      displayName: "测试成员",
      now: 1000,
    });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.before.score).toBe(0);
      expect(first.after.score).toBe(-10);
      expect(first.clampedDelta).toBe(-10);
    }

    const dup = store.applyTurn(key, {
      delta: -5,
      reason: "重复调整",
      turnId: "t1",
      now: 1001,
    });
    expect(dup).toEqual({ ok: false, reason: "adjusted_this_turn" });

    const second = store.applyTurn(key, {
      delta: 10, // clamped to +3
      reason: "道歉",
      turnId: "t2",
      now: 2000,
    });
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.after.score).toBe(-7);
      expect(second.clampedDelta).toBe(3);
    }

    const zero = store.applyTurn(key, { delta: 0, turnId: "t3" });
    expect(zero).toEqual({ ok: false, reason: "zero_delta" });

    const logs = store.listLogs({ channel: "dingtalk", userId: "u2" });
    expect(logs).toHaveLength(2);
    expect(logs[0]?.delta).toBe(3);
    expect(logs[0]?.source).toBe("tag");
    expect(logs[1]?.delta).toBe(-10);
  });

  test("clamps total score within min/max bounds", () => {
    store = new FavourStore({ dbPath: ":memory:" });
    const key = { channel: "qq" as const, userId: "q1" };
    store.setManual(key, { score: -98, reason: "test" });
    const res = store.applyTurn(key, { delta: -10, reason: "again", turnId: "t1" });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.after.score).toBe(-100);
    }
    const logs = store.listLogs({ channel: "qq", userId: "q1" });
    expect(logs[0]?.delta).toBe(-2);
  });

  test("supports manual adjustment validation, listing filter, and removal", () => {
    store = new FavourStore({ dbPath: ":memory:" });
    const k1 = { channel: "dingtalk" as const, userId: "d1" };
    const k2 = { channel: "qq" as const, userId: "q2" };

    expect(() => store!.setManual(k1, { score: 101 })).toThrow();
    expect(() => store!.setManual(k1, { score: 1.5 })).toThrow();

    store.setManual(k1, { score: 45, displayName: "小明", reason: "手动调高", now: 1000 });
    store.setManual(k2, { score: -12, displayName: "小红", reason: "手动调低", now: 2000 });

    expect(store.list()).toHaveLength(2);
    expect(store.list({ channel: "dingtalk" })).toHaveLength(1);
    expect(store.list({ q: "小明" })).toHaveLength(1);

    expect(store.remove(k1)).toBe(true);
    expect(store.remove(k1)).toBe(false);
    expect(store.list()).toHaveLength(1);

    const logs = store.listLogs({ channel: "dingtalk", userId: "d1" });
    expect(logs[0]?.source).toBe("admin");
    expect(logs[0]?.afterScore).toBe(45);
  });
});
