import { describe, expect, test } from "bun:test";
import { GroupTurnScheduler } from "./qq-group-scheduler";

describe("GroupTurnScheduler", () => {
  test("debounces bursts into a single fire with the latest payload and accurate count", async () => {
    const fired: Array<{ groupKey: string; payload: string; count: number }> = [];
    const scheduler = new GroupTurnScheduler<string>({
      onFire: async (groupKey, payload, count) => {
        fired.push({ groupKey, payload, count });
      },
    });

    scheduler.schedule("g1", "m1", { delayMs: 40 });
    await Bun.sleep(15);
    scheduler.schedule("g1", "m2", { delayMs: 40 });
    await Bun.sleep(15);
    scheduler.schedule("g1", "m3", { delayMs: 40 });

    expect(fired).toEqual([]);
    expect(scheduler.hasPending("g1")).toBe(true);

    await Bun.sleep(65);
    expect(fired).toEqual([{ groupKey: "g1", payload: "m3", count: 3 }]);
    expect(scheduler.hasPending("g1")).toBe(false);
    expect(scheduler.isBusy("g1")).toBe(false);
  });

  test("caps continuous bursts with maxWaitMs", async () => {
    const fired: Array<{ payload: string; count: number; elapsed: number }> = [];
    const start = Date.now();
    const scheduler = new GroupTurnScheduler<string>({
      onFire: (groupKey, payload, count) => {
        expect(groupKey).toBe("g1");
        fired.push({ payload, count, elapsed: Date.now() - start });
      },
    });

    scheduler.schedule("g1", "m1", { delayMs: 50, maxWaitMs: 65 });
    await Bun.sleep(25);
    scheduler.schedule("g1", "m2", { delayMs: 50, maxWaitMs: 65 });
    await Bun.sleep(25);
    scheduler.schedule("g1", "m3", { delayMs: 50, maxWaitMs: 65 });

    await Bun.sleep(40);
    expect(fired).toHaveLength(1);
    expect(fired[0]!.payload).toBe("m3");
    expect(fired[0]!.count).toBe(3);
    expect(fired[0]!.elapsed).toBeLessThan(120);
  });

  test("cancel drops pending turn for target group without affecting other groups", async () => {
    const fired: string[] = [];
    const scheduler = new GroupTurnScheduler<string>({
      onFire: (groupKey, payload) => {
        fired.push(`${groupKey}:${payload}`);
      },
    });

    expect(scheduler.cancel("missing")).toBe(false);
    scheduler.schedule("g1", "drop", { delayMs: 30 });
    scheduler.schedule("g2", "keep", { delayMs: 30 });

    expect(scheduler.cancel("g1")).toBe(true);
    expect(scheduler.cancel("g1")).toBe(false);
    expect(scheduler.hasPending("g1")).toBe(false);
    expect(scheduler.hasPending("g2")).toBe(true);

    await Bun.sleep(55);
    expect(fired).toEqual(["g2:keep"]);
  });

  test("defers firing while marked busy, avoids concurrent runs, and release is idempotent", async () => {
    const fired: Array<{ payload: string; count: number }> = [];
    const scheduler = new GroupTurnScheduler<string>({
      onFire: async (_groupKey, payload, count) => {
        fired.push({ payload, count });
      },
    });

    const release = scheduler.markBusy("g1");
    expect(scheduler.isBusy("g1")).toBe(true);

    scheduler.schedule("g1", "while-busy-1", { delayMs: 20 });
    scheduler.schedule("g1", "while-busy-2", { delayMs: 20 });
    await Bun.sleep(45);
    expect(fired).toEqual([]);

    release();
    release(); // idempotent double release
    expect(scheduler.isBusy("g1")).toBe(false);

    await Bun.sleep(45);
    expect(fired).toEqual([{ payload: "while-busy-2", count: 2 }]);
  });

  test("reports onFire errors via onError and clears busy state", async () => {
    const errors: Array<{ groupKey: string; message: string }> = [];
    const scheduler = new GroupTurnScheduler<string>({
      onFire: async () => {
        throw new Error("boom");
      },
      onError: (groupKey, err) => {
        errors.push({ groupKey, message: err instanceof Error ? err.message : String(err) });
      },
    });

    scheduler.schedule("g1", "x", { delayMs: 15 });
    await Bun.sleep(45);

    expect(errors).toEqual([{ groupKey: "g1", message: "boom" }]);
    expect(scheduler.isBusy("g1")).toBe(false);
    expect(scheduler.hasPending("g1")).toBe(false);
  });

  test("stop clears pending timers so nothing fires afterwards", async () => {
    const fired: string[] = [];
    const scheduler = new GroupTurnScheduler<string>({
      onFire: (_groupKey, payload) => {
        fired.push(payload);
      },
    });

    scheduler.schedule("g1", "a", { delayMs: 25 });
    scheduler.schedule("g2", "b", { delayMs: 25 });
    scheduler.stop();

    await Bun.sleep(50);
    expect(fired).toEqual([]);
    expect(scheduler.hasPending("g1")).toBe(false);
  });
});
