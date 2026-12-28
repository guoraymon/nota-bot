import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdminServer } from "./admin-server";
import { SessionHistoryReader } from "./session-history";

describe("AdminServer", () => {
  let root: string;
  let piDir: string;
  let claudeDir: string;
  let server: AdminServer | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nota-bot-admin-test-"));
    piDir = join(root, "pi");
    claudeDir = join(root, "claude");
    mkdirSync(piDir, { recursive: true });
    mkdirSync(claudeDir, { recursive: true });

    const piLines = [
      JSON.stringify({ type: "session", id: "qq-c2c-999", timestamp: "2026-12-28T01:00:00.000Z" }),
      JSON.stringify({
        type: "message",
        id: "m1",
        timestamp: "2026-12-28T01:00:01.000Z",
        message: { role: "user", content: [{ type: "text", text: "你好" }] },
      }),
      JSON.stringify({
        type: "message",
        id: "m2",
        timestamp: "2026-12-28T01:00:02.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "你好呀！" }] },
      }),
    ];
    writeFileSync(join(piDir, "session-qq.jsonl"), piLines.join("\n"), "utf8");
  });

  afterEach(() => {
    server?.stop();
    server = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  test("serves stats, session list, and session detail", async () => {
    const reader = new SessionHistoryReader({ piSessionDir: piDir, claudeProjectDir: claudeDir });
    server = new AdminServer({ reader, port: 0 });
    const { url } = server.start();

    const statsRes = await fetch(`${url}/api/stats`);
    expect(statsRes.status).toBe(200);
    const stats = (await statsRes.json()) as { totalSessions: number; bySource: { pi: number; claude: number } };
    expect(stats.totalSessions).toBe(1);
    expect(stats.bySource).toEqual({ pi: 1, claude: 0 });

    const listRes = await fetch(`${url}/api/sessions?source=pi&q=你好`);
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as { total: number; sessions: Array<{ id: string; sessionId: string }> };
    expect(list.total).toBe(1);
    expect(list.sessions[0]?.sessionId).toBe("qq-c2c-999");

    const detailRes = await fetch(`${url}/api/sessions/pi/session-qq`);
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as { messages: Array<{ role: string; text: string }> };
    expect(detail.messages).toHaveLength(2);
    expect(detail.messages[1]?.text).toBe("你好呀！");

    const notFoundRes = await fetch(`${url}/api/sessions/pi/non-existent`);
    expect(notFoundRes.status).toBe(404);
  });

  test("enforces bearer or query token when configured", async () => {
    const reader = new SessionHistoryReader({ piSessionDir: piDir, claudeProjectDir: claudeDir });
    server = new AdminServer({ reader, port: 0, token: "secret-123" });
    const { url } = server.start();

    // Root HTML remains accessible so UI can prompt for login
    const uiRes = await fetch(`${url}/`);
    expect(uiRes.status).toBe(200);

    // API requires token
    const unauthRes = await fetch(`${url}/api/stats`);
    expect(unauthRes.status).toBe(401);

    const headerAuthRes = await fetch(`${url}/api/stats`, {
      headers: { Authorization: "Bearer secret-123" },
    });
    expect(headerAuthRes.status).toBe(200);

    const queryAuthRes = await fetch(`${url}/api/stats?token=secret-123`);
    expect(queryAuthRes.status).toBe(200);
  });
});
