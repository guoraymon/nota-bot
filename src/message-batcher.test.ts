import { describe, expect, it } from "bun:test";
import { mergeDingTalkBatch } from "./dingtalk-parser";
import { MessageBatcher } from "./message-batcher";

describe("MessageBatcher", () => {
  it("merges burst messages for the same key and isolates different keys", async () => {
    const flushed: Array<{ key: string; items: readonly string[] }> = [];
    const batcher = new MessageBatcher<string>({
      debounceMs: 60,
      maxWaitMs: 300,
      onFlush: (key, items) => {
        flushed.push({ key, items });
      },
    });

    batcher.push("g1::u1", "第一句");
    await Bun.sleep(25);
    batcher.push("g1::u2", "别人说的");
    batcher.push("g1::u1", "第二句");

    await Bun.sleep(100);
    expect(flushed).toHaveLength(2);
    const u1 = flushed.find((f) => f.key === "g1::u1");
    const u2 = flushed.find((f) => f.key === "g1::u2");
    expect(u1?.items).toEqual(["第一句", "第二句"]);
    expect(u2?.items).toEqual(["别人说的"]);
    batcher.stop();
  });

  it("flushes immediately when maxItems is reached", async () => {
    const flushed: Array<readonly string[]> = [];
    const batcher = new MessageBatcher<string>({
      debounceMs: 500,
      maxItems: 3,
      onFlush: (_key, items) => {
        flushed.push(items);
      },
    });

    batcher.push("k1", "a");
    batcher.push("k1", "b");
    expect(batcher.pendingKeys).toBe(1);
    batcher.push("k1", "c");
    await Bun.sleep(20);
    expect(flushed).toEqual([["a", "b", "c"]]);
    expect(batcher.pendingKeys).toBe(0);
    batcher.stop();
  });

  it("flushes when maxWaitMs cap is reached during continuous input", async () => {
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

    batcher.push("k1", "1");
    fakeNow = 40;
    batcher.push("k1", "2");
    fakeNow = 85;
    batcher.push("k1", "3");
    await Bun.sleep(20);
    expect(flushed).toEqual([["1", "2", "3"]]);
    batcher.stop();
  });

  it("cancel discards buffered items and stop clears all pending timers", async () => {
    const flushed: Array<readonly string[]> = [];
    const batcher = new MessageBatcher<string>({
      debounceMs: 60,
      onFlush: (_key, items) => {
        flushed.push(items);
      },
    });

    batcher.push("k1", "stale");
    const discarded = batcher.cancel("k1");
    expect(discarded).toEqual(["stale"]);

    batcher.push("k2", "pending");
    batcher.stop();
    await Bun.sleep(100);
    expect(flushed).toHaveLength(0);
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
