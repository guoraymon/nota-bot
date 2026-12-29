import { describe, expect, it } from "bun:test";
import { mergeDingTalkBatch } from "./dingtalk-parser";
import { MessageBatcher } from "./message-batcher";

describe("MessageBatcher", () => {
  it("dispatches idle normal messages immediately without waiting for debounceMs", async () => {
    const flushed: Array<{ key: string; items: readonly string[] }> = [];
    const batcher = new MessageBatcher<string>({
      debounceMs: 1500,
      onFlush: (key, items) => {
        flushed.push({ key, items });
      },
    });

    const start = Date.now();
    batcher.push("g1::u1", "你好");
    await Bun.sleep(20);
    expect(Date.now() - start).toBeLessThan(200);
    expect(flushed).toEqual([{ key: "g1::u1", items: ["你好"] }]);
    batcher.stop();
  });

  it("defers empty-text messages and merges immediately when follow-up text arrives", async () => {
    const flushed: Array<{ key: string; items: readonly string[] }> = [];
    const batcher = new MessageBatcher<string>({
      debounceMs: 500,
      maxWaitMs: 1000,
      onFlush: (key, items) => {
        flushed.push({ key, items });
      },
    });

    batcher.push("g1::u1", "[image]", { defer: true });
    await Bun.sleep(25);
    expect(flushed).toHaveLength(0);
    expect(batcher.pendingKeys).toBe(1);

    // Follow-up text flushes both immediately without waiting for the 500ms timer.
    batcher.push("g1::u1", "帮忙看看这张图");
    await Bun.sleep(20);
    expect(flushed).toEqual([{ key: "g1::u1", items: ["[image]", "帮忙看看这张图"] }]);
    expect(batcher.pendingKeys).toBe(0);
    batcher.stop();
  });

  it("coalesces burst messages while a flush is in flight and isolates other keys", async () => {
    const flushed: Array<{ key: string; items: readonly string[] }> = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const batcher = new MessageBatcher<string>({
      debounceMs: 1500,
      onFlush: async (key, items) => {
        flushed.push({ key, items });
        if (key === "g1::u1" && items[0] === "第一句") {
          await firstGate;
        }
      },
    });

    batcher.push("g1::u1", "第一句");
    await Bun.sleep(15);
    expect(flushed).toEqual([{ key: "g1::u1", items: ["第一句"] }]);

    // While u1 is busy, u2 still dispatches immediately, and u1's burst queues into one batch.
    batcher.push("g1::u1", "补充1");
    batcher.push("g1::u1", "补充2");
    batcher.push("g1::u2", "别人的消息");
    await Bun.sleep(20);

    expect(flushed).toEqual([
      { key: "g1::u1", items: ["第一句"] },
      { key: "g1::u2", items: ["别人的消息"] },
    ]);
    expect(batcher.pendingKeys).toBe(1);

    releaseFirst();
    await Bun.sleep(25);
    expect(flushed).toEqual([
      { key: "g1::u1", items: ["第一句"] },
      { key: "g1::u2", items: ["别人的消息"] },
      { key: "g1::u1", items: ["补充1", "补充2"] },
    ]);
    expect(batcher.pendingKeys).toBe(0);
    batcher.stop();
  });

  it("flushes deferred messages when maxItems is reached", async () => {
    const flushed: Array<readonly string[]> = [];
    const batcher = new MessageBatcher<string>({
      debounceMs: 500,
      maxItems: 3,
      onFlush: (_key, items) => {
        flushed.push(items);
      },
    });

    batcher.push("k1", "a", { defer: true });
    batcher.push("k1", "b", { defer: true });
    expect(batcher.pendingKeys).toBe(1);
    batcher.push("k1", "c", { defer: true });
    await Bun.sleep(20);
    expect(flushed).toEqual([["a", "b", "c"]]);
    expect(batcher.pendingKeys).toBe(0);
    batcher.stop();
  });

  it("flushes deferred messages when maxWaitMs cap is reached during continuous input", async () => {
    let fakeNow = 0;
    const flushed: Array<readonly string[]> = [];
    const batcher = new MessageBatcher<string>({
      debounceMs: 50,
      maxWaitMs: 80,
      now: () => fakeNow,
      onFlush: (_key, items) => {
        flushed.push(items);
      },
    });

    batcher.push("k1", "1", { defer: true });
    fakeNow = 40;
    batcher.push("k1", "2", { defer: true });
    fakeNow = 85;
    batcher.push("k1", "3", { defer: true });
    await Bun.sleep(20);
    expect(flushed).toEqual([["1", "2", "3"]]);
    batcher.stop();
  });

  it("cancel discards buffered items (idle and busy) and stop clears all pending timers", async () => {
    const flushed: Array<readonly string[]> = [];
    let releaseBusy!: () => void;
    const busyGate = new Promise<void>((resolve) => {
      releaseBusy = resolve;
    });

    const batcher = new MessageBatcher<string>({
      debounceMs: 60,
      onFlush: async (key, items) => {
        flushed.push(items);
        if (key === "busy") {
          await busyGate;
        }
      },
    });

    batcher.push("k1", "stale", { defer: true });
    expect(batcher.cancel("k1")).toEqual(["stale"]);

    batcher.push("busy", "running");
    await Bun.sleep(10);
    batcher.push("busy", "queued-before-reset");
    expect(batcher.cancel("busy")).toEqual(["queued-before-reset"]);
    releaseBusy();
    await Bun.sleep(20);

    batcher.push("k2", "pending", { defer: true });
    batcher.stop();
    await Bun.sleep(100);
    expect(flushed).toEqual([["running"]]);
  });
});

describe("mergeDingTalkBatch", () => {
  it("merges text+text, image+text, and bare-mention+text using latest meta", () => {
    const mergedText = mergeDingTalkBatch([
      { parsed: { text: "先发一句", downloadCodes: [] }, meta: { webhook: "old" } },
      { parsed: { text: "再补一句", downloadCodes: [] }, meta: { webhook: "new" } },
    ]);
    expect(mergedText.rawContent).toBe("先发一句\n再补一句");
    expect(mergedText.downloadCodes).toEqual([]);
    expect(mergedText.latest.webhook).toBe("new");

    const mergedImgText = mergeDingTalkBatch([
      { parsed: { text: "", downloadCodes: ["img_1"] }, meta: { webhook: "w1" } },
      { parsed: { text: "帮忙看看这个报错", downloadCodes: [] }, meta: { webhook: "w2" } },
    ]);
    expect(mergedImgText.rawContent).toBe("帮忙看看这个报错");
    expect(mergedImgText.downloadCodes).toEqual(["img_1"]);
    expect(mergedImgText.latest.webhook).toBe("w2");

    const mergedBareMention = mergeDingTalkBatch([
      { parsed: { text: "", downloadCodes: [] }, meta: { webhook: "w1" } },
      { parsed: { text: "在吗", downloadCodes: [] }, meta: { webhook: "w2" } },
    ]);
    expect(mergedBareMention.rawContent).toBe("在吗");
    expect(mergedBareMention.latest.webhook).toBe("w2");
  });
});
