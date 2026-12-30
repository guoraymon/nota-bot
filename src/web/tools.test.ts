import { describe, expect, it } from "bun:test";
import type { AgentAskOptions, AgentBridge } from "../agent-bridge";
import {
  ClaudeWebProvider,
  createWebTools,
  MAX_FETCH_CHARS_LIMIT,
  MAX_QUERY_CHARS,
  truncateWebOutput,
  UNTRUSTED_WEB_NOTE,
  validateWebQuery,
  validateWebUrl,
  type WebProvider,
} from "./index";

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
  it("exposes web_search and web_fetch with open-world chat/scheduled metadata", () => {
    const provider: WebProvider = {
      search: async () => "ok",
      fetch: async () => "ok",
    };
    const tools = createWebTools({ provider });
    expect(tools.map((t) => t.name)).toEqual(["web_search", "web_fetch"]);
    for (const tool of tools) {
      expect(tool.scopes).toEqual(["chat", "scheduled"]);
      expect(tool.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      });
    }
  });

  it("passes cleaned args to provider, clamps maxChars, and wraps outputs", async () => {
    const calls: Array<{ kind: string; args: unknown }> = [];
    const provider: WebProvider = {
      search: async (args) => {
        calls.push({ kind: "search", args });
        return "search result summary";
      },
      fetch: async (args) => {
        calls.push({ kind: "fetch", args });
        return "page body";
      },
    };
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
    const provider: WebProvider = {
      search: async () => {
        throw new Error("upstream search failed");
      },
      fetch: async () => {
        throw new Error("upstream fetch failed");
      },
    };
    const [searchTool, fetchTool] = createWebTools({ provider });
    await expect(searchTool!.handler({ query: "bun" })).rejects.toThrow("upstream search failed");
    await expect(fetchTool!.handler({ url: "https://example.com" })).rejects.toThrow(
      "upstream fetch failed"
    );
  });
});

describe("ClaudeWebProvider", () => {
  it("runs ephemeral WebSearch-only and WebFetch-only calls on the underlying agent", async () => {
    const recorded: Array<{ sessionId: string; prompt: string; options?: AgentAskOptions }> = [];
    const mockAgent: Pick<AgentBridge, "ask"> = {
      async ask(sessionId, prompt, options) {
        recorded.push({ sessionId, prompt, options });
        return "mocked reply";
      },
    };

    const provider = new ClaudeWebProvider({ agent: mockAgent });
    expect(await provider.search({ query: "bun release", focus: "version" })).toBe("mocked reply");
    expect(await provider.fetch({ url: "https://bun.sh", focus: "highlights", maxChars: 2000 })).toBe(
      "mocked reply"
    );

    expect(recorded).toHaveLength(2);
    expect(recorded[0]!.sessionId).toBe("web-search");
    expect(recorded[0]!.options).toEqual({ ephemeral: true, allowedTools: ["WebSearch"] });
    expect(recorded[0]!.prompt).toContain("bun release");
    expect(recorded[0]!.prompt).toContain("version");

    expect(recorded[1]!.sessionId).toBe("web-fetch");
    expect(recorded[1]!.options).toEqual({ ephemeral: true, allowedTools: ["WebFetch"] });
    expect(recorded[1]!.prompt).toContain("https://bun.sh");
    expect(recorded[1]!.prompt).toContain("highlights");
    expect(recorded[1]!.prompt).toContain("2000");
  });
});
