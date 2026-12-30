import { describe, expect, it } from "bun:test";
import { TaskAbortedError, TaskExecutionError, type AgentAskOptions, type AgentBridge } from "../agent-bridge";
import type { HostToolServer } from "../mcp/host-tool-server";
import {
  ClaudeWebProvider,
  createWebResearchController,
  createWebTools,
  MAX_FETCH_CHARS_LIMIT,
  MAX_QUERY_CHARS,
  truncateWebOutput,
  UNTRUSTED_WEB_NOTE,
  validateResearchQuestion,
  validateResearchUrls,
  validateWebQuery,
  validateWebUrl,
  type WebProvider,
} from "./index";

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(10);
  }
  throw new Error("Timed out waiting for condition");
}

function makeFakeToolServer() {
  const registered: string[] = [];
  const unregistered: string[] = [];
  const server = {
    registerTurn(turnId: string) {
      registered.push(turnId);
    },
    unregisterTurn(turnId: string) {
      unregistered.push(turnId);
    },
  } as unknown as HostToolServer;
  return { server, registered, unregistered };
}

function makeStubProvider(overrides: Partial<WebProvider> = {}): WebProvider {
  return {
    search: async () => "ok",
    fetch: async () => "ok",
    research: async () => "ok",
    ...overrides,
  };
}

describe("validateWebQuery", () => {
  it("accepts and trims valid queries", () => {
    expect(validateWebQuery("  bun 1.5 release notes  ")).toBe("bun 1.5 release notes");
  });

  it("rejects empty, non-string, or overly long queries", () => {
    expect(() => validateWebQuery("")).toThrow();
    expect(() => validateWebQuery("   ")).toThrow();
    expect(() => validateWebQuery(123)).toThrow();
    expect(() => validateWebQuery("a".repeat(MAX_QUERY_CHARS + 1))).toThrow();
  });
});

describe("validateResearchQuestion and validateResearchUrls", () => {
  it("validates research question and deduplicates public URLs", () => {
    expect(validateResearchQuestion("  布奇婚后真的翻垃圾桶吗  ")).toBe("布奇婚后真的翻垃圾桶吗");
    expect(() => validateResearchQuestion("")).toThrow();
    expect(validateResearchUrls(undefined)).toBeUndefined();
    expect(validateResearchUrls(["https://example.com", "https://example.com"])).toEqual([
      "https://example.com/",
    ]);
    expect(() => validateResearchUrls(["http://127.0.0.1:3789/"])).toThrow();
    expect(() => validateResearchUrls("https://example.com")).toThrow();
  });
});

describe("validateWebUrl", () => {
  it("accepts public http and https URLs", () => {
    expect(validateWebUrl("https://bun.sh/docs")).toBe("https://bun.sh/docs");
    expect(validateWebUrl(" http://example.com/a?b=1 ")).toBe("http://example.com/a?b=1");
  });

  it("rejects disallowed protocols and credentials", () => {
    expect(() => validateWebUrl("file:///etc/passwd")).toThrow();
    expect(() => validateWebUrl("javascript:alert(1)")).toThrow();
    expect(() => validateWebUrl("https://user:pass@example.com/")).toThrow();
    expect(() => validateWebUrl("not-a-url")).toThrow();
  });

  it("blocks localhost, private/reserved IPs, IPv6 loopback/mapped v4, and internal suffixes", () => {
    const blocked = [
      "http://localhost:3789",
      "http://sub.localhost/test",
      "http://127.0.0.1:3789",
      "http://10.0.0.1/internal",
      "http://172.16.0.1/admin",
      "http://192.168.1.1/router",
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]:3789",
      "http://[::ffff:127.0.0.1]/",
      "http://foo.internal/api",
      "http://printer.local/",
      "http://2130706433/",
      "http://0x7f000001/",
    ];
    for (const url of blocked) {
      expect(() => validateWebUrl(url)).toThrow();
    }
  });
});

describe("truncateWebOutput", () => {
  it("handles empty output cleanly", () => {
    expect(truncateWebOutput("   \n\t ", 500)).toBe("(未获取到有效网页内容)");
  });

  it("appends untrusted note without duplicating it", () => {
    const out = truncateWebOutput("hello world", 500);
    expect(out).toBe(`hello world\n\n${UNTRUSTED_WEB_NOTE}`);
    expect(truncateWebOutput(out, 500)).toBe(out);
  });

  it("truncates long content before appending note", () => {
    const out = truncateWebOutput("abcdef123456", 6);
    expect(out).toContain("abcdef");
    expect(out).not.toContain("123456");
    expect(out).toContain("内容较长已截断");
    expect(out.endsWith(UNTRUSTED_WEB_NOTE)).toBe(true);
  });
});

describe("createWebTools", () => {
  it("defaults web_search and web_fetch to scheduled scope with open-world metadata", () => {
    const tools = createWebTools({ provider: makeStubProvider() });
    expect(tools.map((t) => t.name)).toEqual(["web_search", "web_fetch"]);
    for (const tool of tools) {
      expect(tool.scopes).toEqual(["scheduled"]);
      expect(tool.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      });
    }
  });

  it("passes cleaned args to provider, clamps maxChars, and wraps outputs", async () => {
    const calls: Array<{ kind: string; args: unknown }> = [];
    const provider = makeStubProvider({
      search: async (args) => {
        calls.push({ kind: "search", args });
        return "search result summary";
      },
      fetch: async (args) => {
        calls.push({ kind: "fetch", args });
        return "page body";
      },
    });
    const [searchTool, fetchTool] = createWebTools({ provider });

    const searchOut = await searchTool!.handler({ query: "  bun 1.5  ", focus: "  perf  " });
    expect(searchOut).toBe(`search result summary\n\n${UNTRUSTED_WEB_NOTE}`);
    expect(calls[0]).toEqual({
      kind: "search",
      args: { query: "bun 1.5", focus: "perf" },
    });

    const fetchLow = await fetchTool!.handler({
      url: "https://example.com/post",
      focus: "  title  ",
      maxChars: 100,
    });
    expect(fetchLow).toBe(`page body\n\n${UNTRUSTED_WEB_NOTE}`);
    expect(calls[1]).toEqual({
      kind: "fetch",
      args: { url: "https://example.com/post", focus: "title", maxChars: 500 },
    });

    await fetchTool!.handler({
      url: "https://example.com/big",
      maxChars: 999_999,
    });
    expect(calls[2]).toEqual({
      kind: "fetch",
      args: { url: "https://example.com/big", focus: undefined, maxChars: MAX_FETCH_CHARS_LIMIT },
    });
  });

  it("propagates provider errors directly without swallowing", async () => {
    const provider = makeStubProvider({
      search: async () => {
        throw new Error("upstream search failed");
      },
      fetch: async () => {
        throw new Error("upstream fetch failed");
      },
    });
    const [searchTool, fetchTool] = createWebTools({ provider });
    await expect(searchTool!.handler({ query: "bun" })).rejects.toThrow("upstream search failed");
    await expect(fetchTool!.handler({ url: "https://example.com" })).rejects.toThrow(
      "upstream fetch failed"
    );
  });
});

describe("ClaudeWebProvider", () => {
  it("runs ephemeral WebSearch-only, WebFetch-only, and combined research calls", async () => {
    const recorded: Array<{ sessionId: string; prompt: string; options?: AgentAskOptions }> = [];
    const mockAgent: Pick<AgentBridge, "ask"> = {
      async ask(sessionId, prompt, options) {
        recorded.push({ sessionId, prompt, options });
        return "mocked reply";
      },
    };
    const ac = new AbortController();

    const provider = new ClaudeWebProvider({ agent: mockAgent });
    expect(await provider.search({ query: "bun release", focus: "version" })).toBe("mocked reply");
    expect(await provider.fetch({ url: "https://bun.sh", focus: "highlights", maxChars: 2000 })).toBe(
      "mocked reply"
    );
    expect(
      await provider.research({
        question: "verify claim",
        urls: ["https://example.com/a"],
        signal: ac.signal,
      })
    ).toBe("mocked reply");

    expect(recorded).toHaveLength(3);
    expect(recorded[0]!.sessionId).toBe("web-search");
    expect(recorded[0]!.options).toEqual({ ephemeral: true, allowedTools: ["WebSearch"] });
    expect(recorded[0]!.prompt).toContain("[当前时间:");
    expect(recorded[1]!.sessionId).toBe("web-fetch");
    expect(recorded[1]!.options).toEqual({ ephemeral: true, allowedTools: ["WebFetch"] });
    expect(recorded[1]!.prompt).toContain("[当前时间:");

    expect(recorded[2]!.sessionId).toBe("web-research");
    expect(recorded[2]!.options?.ephemeral).toBe(true);
    expect(recorded[2]!.options?.allowedTools).toEqual(["WebSearch", "WebFetch"]);
    expect(recorded[2]!.options?.signal).toBe(ac.signal);
    expect(recorded[2]!.prompt).toContain("[当前时间:");
    expect(recorded[2]!.prompt).toContain("verify claim");
    expect(recorded[2]!.prompt).toContain("https://example.com/a");
  });
});

describe("createWebResearchController", () => {
  it("rejects private URLs synchronously without emitting notice or calling provider", () => {
    let called = false;
    const notices: string[] = [];
    const controller = createWebResearchController({
      provider: makeStubProvider({
        research: async () => {
          called = true;
          return "should not run";
        },
      }),
      creationNotice: "[联网助手已上线]",
    });
    const askTool = controller.tools.find((t) => t.name === "ask_web_research")!;
    expect(() =>
      askTool.handler(
        { question: "read this", urls: ["http://127.0.0.1:3789/secret"] },
        {
          turnId: "t1",
          scope: "chat",
          sessionId: "s-ssrf",
          onSubtaskNotice: (n) => notices.push(n),
        }
      )
    ).toThrow();
    expect(called).toBe(false);
    expect(notices).toEqual([]);
  });

  it("returns immediately, emits notice, synthesizes findings via mainAgent, and delivers progress", async () => {
    const notices: string[] = [];
    const progress: string[] = [];
    let synthPrompt = "";
    const { server, registered, unregistered } = makeFakeToolServer();
    const provider = makeStubProvider({
      research: async () => "核实结果：Bun 最新版为 1.5.0，来源 https://bun.sh",
    });
    const mainAgent: AgentBridge = {
      ask: async (_sessionId, prompt) => {
        synthPrompt = prompt;
        return "查到了，最新版是 Bun 1.5.0～";
      },
    };

    const controller = createWebResearchController({
      provider,
      creationNotice: "[联网深查中]",
      maxOutputChars: 1000,
    });
    controller.attachMain(mainAgent, server);
    const askTool = controller.tools.find((t) => t.name === "ask_web_research")!;
    expect(askTool.scopes).toEqual(["chat"]);

    const ack = await askTool.handler(
      { question: "bun latest version" },
      {
        turnId: "t2",
        scope: "chat",
        sessionId: "s-ok",
        onSubtaskNotice: (n) => notices.push(n),
        onProgress: (text) => {
          progress.push(text);
        },
      }
    );

    expect(ack).toContain("已受理");
    expect(notices).toEqual(["[联网深查中]"]);

    await waitFor(() => progress.length === 1);
    expect(synthPrompt).toContain("Bun 最新版为 1.5.0");
    expect(synthPrompt).toContain(UNTRUSTED_WEB_NOTE);
    expect(progress[0]).toBe("查到了，最新版是 Bun 1.5.0～");
    expect(registered).toHaveLength(1);
    expect(unregistered).toEqual(registered);
  });

  it("cancels in-flight task via cancel_web_research and suppresses late delivery", async () => {
    const signals: AbortSignal[] = [];
    const progress: string[] = [];
    const controller = createWebResearchController({
      provider: makeStubProvider({
        research: ({ signal }) => {
          signals.push(signal!);
          return new Promise<string>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new TaskAbortedError()), { once: true });
          });
        },
      }),
    });
    const askTool = controller.tools.find((t) => t.name === "ask_web_research")!;
    const cancelTool = controller.tools.find((t) => t.name === "cancel_web_research")!;

    await askTool.handler(
      { question: "slow query" },
      { turnId: "t3", scope: "chat", sessionId: "s-cancel", onProgress: (t) => void progress.push(t) }
    );
    const cancelMsg = await cancelTool.handler({}, { turnId: "t4", scope: "chat", sessionId: "s-cancel" });

    expect(cancelMsg).toContain("已中断");
    expect(signals[0]?.aborted).toBe(true);
    await Bun.sleep(30);
    expect(progress).toEqual([]);
  });

  it("synthesizes failure via mainAgent and falls back to static message when synthesis fails", async () => {
    const progress: string[] = [];
    const { server, unregistered } = makeFakeToolServer();
    const controller = createWebResearchController({
      provider: makeStubProvider({
        research: async () => {
          throw new TaskExecutionError("timeout", "timed out");
        },
      }),
    });
    controller.attachMain(
      { ask: async () => { throw new Error("main down"); } },
      server
    );
    const askTool = controller.tools.find((t) => t.name === "ask_web_research")!;

    await askTool.handler(
      { question: "timeout test" },
      { turnId: "t5", scope: "chat", sessionId: "s-fail", onProgress: (t) => void progress.push(t) }
    );

    await waitFor(() => progress.length === 1);
    expect(progress[0]).toContain("超时");
    expect(unregistered).toHaveLength(1);
  });
});
