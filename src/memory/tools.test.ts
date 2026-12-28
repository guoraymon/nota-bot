import { afterEach, describe, expect, test } from "bun:test";
import { MemoryStore } from "./store";
import { createMemoryTools, inferMemoryContext, type MemoryTurnContext } from "./tools";

describe("memory MCP tools", () => {
  let store: MemoryStore | undefined;

  afterEach(() => {
    store?.close();
    store = undefined;
  });

  test("saves, searches, and forgets memories within visible scope", async () => {
    store = new MemoryStore({ dbPath: ":memory:" });
    let currentCtx: MemoryTurnContext | undefined = inferMemoryContext("dingtalk-c2c-alice", {
      channel: "dingtalk",
      isGroup: false,
      userId: "alice",
    });

    const tools = createMemoryTools(store, () => currentCtx);
    const saveTool = tools.find((t) => t.name === "memory_save")!;
    const searchTool = tools.find((t) => t.name === "memory_search")!;
    const forgetTool = tools.find((t) => t.name === "memory_forget")!;

    const saveOut = await saveTool.handler({
      content: "Alice 习惯用 bun 运行测试",
      tags: ["工具", "偏好"],
    });
    expect(saveOut).toContain("已保存记忆");
    const match = /\((mem_[a-f0-9]+)\)/.exec(saveOut);
    expect(match).not.toBeNull();
    const factId = match![1]!;

    const searchOut = await searchTool.handler({ query: "bun" });
    expect(searchOut).toContain(factId);
    expect(searchOut).toContain("Alice 习惯用 bun 运行测试");

    // Switch to another user: cannot see or forget Alice's private memory
    currentCtx = inferMemoryContext("dingtalk-c2c-bob", {
      channel: "dingtalk",
      isGroup: false,
      userId: "bob",
    });
    expect(await searchTool.handler({ query: "bun" })).toContain("未找到");
    expect(await forgetTool.handler({ id: factId })).toContain("遗忘记忆失败");

    // Switch back to Alice: can forget
    currentCtx = inferMemoryContext("dingtalk-c2c-alice", {
      channel: "dingtalk",
      isGroup: false,
      userId: "alice",
    });
    expect(await forgetTool.handler({ id: factId })).toContain(`已遗忘记忆：${factId}`);
    expect(await searchTool.handler({ query: "bun" })).toContain("未找到");
  });
});
