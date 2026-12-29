import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostToolServer } from "./host-tool-server";
import { ScopedFsGuard } from "./scoped-fs";

let tempBase: string;
let allowedRoot: string;
let outsideFile: string;
let server: HostToolServer;
let endpoint: { url: string; token: string };

async function callRpc(method: string, params?: Record<string, unknown>, token = endpoint.token) {
  const res = await fetch(endpoint.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, body: res.status === 200 ? ((await res.json()) as any) : await res.text() };
}

beforeAll(() => {
  tempBase = mkdtempSync(join(tmpdir(), "nota-bot-mcp-"));
  allowedRoot = join(tempBase, "demo-project");
  outsideFile = join(tempBase, "secret-outside.txt");

  mkdirSync(join(allowedRoot, "server", "test"), { recursive: true });
  writeFileSync(outsideFile, "TOP_SECRET_OUTSIDE");
  writeFileSync(join(allowedRoot, ".env"), "API_KEY=12345");
  writeFileSync(join(allowedRoot, "config.json"), '{"secret":"abc"}');
  writeFileSync(join(allowedRoot, "server", "test", "hello.ts"), "export const greet = () => 'hello world';\n");

  const guard = new ScopedFsGuard([allowedRoot]);
  server = new HostToolServer(guard.createTools());
  endpoint = server.start();
});

afterAll(() => {
  server.stop();
  rmSync(tempBase, { recursive: true, force: true });
});

describe("HostToolServer + ScopedFsGuard", () => {
  test("rejects unauthorized requests with 401", async () => {
    const res = await callRpc("tools/list", undefined, "wrong-token");
    expect(res.status).toBe(401);
  });

  test("lists only read-only fs tools without exposing allowed roots", async () => {
    const res = await callRpc("tools/list");
    expect(res.status).toBe(200);
    const names = res.body.result.tools.map((t: any) => t.name);
    expect(names).toEqual(["list_dir", "find_files", "grep_text", "read_file"]);
  });

  test("reads and searches files inside allowed root", async () => {
    const readRes = await callRpc("tools/call", {
      name: "read_file",
      arguments: { path: join(allowedRoot, "server", "test", "hello.ts") },
    });
    expect(readRes.body.result.isError).toBeUndefined();
    expect(readRes.body.result.content[0].text).toContain("hello world");

    const grepRes = await callRpc("tools/call", {
      name: "grep_text",
      arguments: { path: allowedRoot, query: "hello world" },
    });
    expect(grepRes.body.result.content[0].text).toContain("server/test/hello.ts:1:");
  });

  test("blocks path traversal, outside paths, and sensitive files", async () => {
    const traversal = await callRpc("tools/call", {
      name: "read_file",
      arguments: { path: join(allowedRoot, "..", "secret-outside.txt") },
    });
    expect(traversal.body.result.isError).toBe(true);

    const outside = await callRpc("tools/call", {
      name: "read_file",
      arguments: { path: outsideFile },
    });
    expect(outside.body.result.isError).toBe(true);

    const envFile = await callRpc("tools/call", {
      name: "read_file",
      arguments: { path: join(allowedRoot, ".env") },
    });
    expect(envFile.body.result.isError).toBe(true);

    const cfgFile = await callRpc("tools/call", {
      name: "read_file",
      arguments: { path: join(allowedRoot, "config.json") },
    });
    expect(cfgFile.body.result.isError).toBe(true);
  });

  test("isolates tool visibility and context per X-Nota-Turn header", async () => {
    const scopedServer = new HostToolServer([
      {
        name: "chat_only",
        description: "chat tool",
        inputSchema: { type: "object", properties: {} },
        scopes: ["chat"],
        handler: (_args, ctx) => `chat:${ctx?.sessionId ?? "none"}`,
      },
      {
        name: "sched_only",
        description: "scheduled tool",
        inputSchema: { type: "object", properties: {} },
        scopes: ["scheduled"],
        handler: (_args, ctx) => `sched:${ctx?.sessionId ?? "none"}`,
      },
    ]);
    const ep = scopedServer.start();
    try {
      scopedServer.registerTurn("turn-chat", {
        turnId: "turn-chat",
        scope: "chat",
        sessionId: "s-chat",
      });
      scopedServer.registerTurn("turn-sched", {
        turnId: "turn-sched",
        scope: "scheduled",
        sessionId: "s-sched",
      });

      const rpc = async (turnId: string, method: string, params?: Record<string, unknown>) => {
        const res = await fetch(ep.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${ep.token}`,
            "X-Nota-Turn": turnId,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        return (await res.json()) as any;
      };

      const chatList = await rpc("turn-chat", "tools/list");
      expect(chatList.result.tools.map((t: any) => t.name)).toEqual(["chat_only"]);

      const schedList = await rpc("turn-sched", "tools/list");
      expect(schedList.result.tools.map((t: any) => t.name)).toEqual(["sched_only"]);

      const denied = await rpc("turn-sched", "tools/call", { name: "chat_only", arguments: {} });
      expect(denied.result.isError).toBe(true);

      const allowed = await rpc("turn-sched", "tools/call", { name: "sched_only", arguments: {} });
      expect(allowed.result.content[0].text).toBe("sched:s-sched");
    } finally {
      scopedServer.stop();
    }
  });
});
