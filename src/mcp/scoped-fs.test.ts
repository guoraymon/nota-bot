import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostToolServer } from "./host-tool-server";
import { ScopedFsGuard } from "./scoped-fs";

let tempBase: string;
let wsRoot: string;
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
  wsRoot = join(tempBase, "demo-project");
  outsideFile = join(tempBase, "secret-outside.txt");

  mkdirSync(join(wsRoot, "server", "test"), { recursive: true });
  writeFileSync(outsideFile, "TOP_SECRET_OUTSIDE");
  writeFileSync(join(wsRoot, ".env"), "API_KEY=12345");
  writeFileSync(join(wsRoot, "config.json"), '{"secret":"abc"}');
  writeFileSync(join(wsRoot, "server", "test", "hello.ts"), "export const greet = () => 'hello laoye';\n");

  const guard = new ScopedFsGuard([
    { name: "demo", root: wsRoot, description: "Demo workspace" },
  ]);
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

  test("lists read-only tools", async () => {
    const res = await callRpc("tools/list");
    expect(res.status).toBe(200);
    const names = res.body.result.tools.map((t: any) => t.name);
    expect(names).toEqual(["list_workspaces", "list_dir", "find_files", "grep_text", "read_file"]);
  });

  test("reads and searches files inside whitelisted workspace", async () => {
    const readRes = await callRpc("tools/call", {
      name: "read_file",
      arguments: { workspace: "demo", path: "server/test/hello.ts" },
    });
    expect(readRes.body.result.isError).toBeUndefined();
    expect(readRes.body.result.content[0].text).toContain("hello laoye");

    const grepRes = await callRpc("tools/call", {
      name: "grep_text",
      arguments: { workspace: "demo", query: "laoye" },
    });
    expect(grepRes.body.result.content[0].text).toContain("server/test/hello.ts:1:");
  });

  test("blocks path traversal, absolute paths, and sensitive files", async () => {
    const traversal = await callRpc("tools/call", {
      name: "read_file",
      arguments: { workspace: "demo", path: "../secret-outside.txt" },
    });
    expect(traversal.body.result.isError).toBe(true);

    const absolute = await callRpc("tools/call", {
      name: "read_file",
      arguments: { workspace: "demo", path: outsideFile },
    });
    expect(absolute.body.result.isError).toBe(true);

    const envFile = await callRpc("tools/call", {
      name: "read_file",
      arguments: { workspace: "demo", path: ".env" },
    });
    expect(envFile.body.result.isError).toBe(true);

    const cfgFile = await callRpc("tools/call", {
      name: "read_file",
      arguments: { workspace: "demo", path: "config.json" },
    });
    expect(cfgFile.body.result.isError).toBe(true);
  });
});
