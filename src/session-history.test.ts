import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveClaudeSandboxCwd } from "./claude-bridge";
import { encodeClaudeCwd, encodePiCwd, SessionHistoryReader } from "./session-history";

describe("SessionHistoryReader", () => {
  let root: string;
  let piDir: string;
  let claudeDir: string;
  let claudeMapPath: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nota-bot-history-test-"));
    piDir = join(root, "pi-sessions");
    claudeDir = join(root, "claude-projects");
    claudeMapPath = join(root, "sessions.json");
    mkdirSync(piDir, { recursive: true });
    mkdirSync(claudeDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("encodes cwd for Pi and Claude", () => {
    expect(encodePiCwd("D:\\workspace\\projects\\nota-bot")).toBe("--D--workspace-projects-nota-bot--");
    expect(encodeClaudeCwd("D:\\workspace\\projects\\nota-bot")).toBe("D--workspace-projects-nota-bot");
  });

  test("parses Pi and Claude jsonl sessions and supports filtering", () => {
    const piLines = [
      JSON.stringify({
        type: "session",
        version: 3,
        id: "dingtalk-c2c-1001",
        timestamp: "2026-12-25T08:00:00.000Z",
      }),
      JSON.stringify({
        type: "model_change",
        provider: "pika",
        modelId: "deepseek-v4-flash",
      }),
      JSON.stringify({
        type: "message",
        id: "m0",
        timestamp: "2026-12-25T08:00:01.000Z",
        message: { role: "system", content: "secret system prompt" },
      }),
      JSON.stringify({
        type: "message",
        id: "m1",
        timestamp: "2026-12-25T08:00:02.000Z",
        message: { role: "user", content: [{ type: "text", text: "你好，帮我查一下副本配置" }] },
      }),
      JSON.stringify({
        type: "message",
        id: "m2",
        timestamp: "2026-12-25T08:00:05.000Z",
        message: {
          role: "assistant",
          usage: { input: 200, cacheRead: 1800, cacheWrite: 0, output: 50 },
          content: [
            { type: "thinking", thinking: "internal reasoning" },
            { type: "toolCall", name: "ask_code_assistant", arguments: { question: "副本配置" } },
            { type: "text", text: "好的，正在帮你查询中。" },
          ],
        },
      }),
    ];
    writeFileSync(join(piDir, "2026-12-25T08-00-00Z_dingtalk-c2c-1001.jsonl"), piLines.join("\n"), "utf8");

    const claudeUuid = "0dbd5e96-ed27-4de1-a3db-4395834f0297";
    writeFileSync(
      claudeMapPath,
      JSON.stringify({
        "code-assistant-1798427658349": { uuid: claudeUuid, initialized: true },
      }),
      "utf8"
    );

    const claudeLines = [
      JSON.stringify({
        type: "user",
        uuid: "u1",
        timestamp: "2026-12-28T03:14:18.921Z",
        message: { role: "user", content: "帮会副本的开启接口在哪里？" },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a1",
        timestamp: "2026-12-28T03:14:20.000Z",
        message: {
          id: "msg_1",
          model: "pika/deepseek-v4.1-flash",
          role: "assistant",
          content: [{ type: "thinking", thinking: "need to read code" }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a2",
        timestamp: "2026-12-28T03:14:21.000Z",
        message: {
          id: "msg_1",
          model: "pika/deepseek-v4.1-flash",
          role: "assistant",
          content: [{ type: "tool_use", name: "Read", input: { file_path: "src/club.php" } }],
        },
      }),
      JSON.stringify({
        type: "user",
        uuid: "u2",
        timestamp: "2026-12-28T03:14:22.000Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t1", content: "file content..." }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a3",
        timestamp: "2026-12-28T03:14:25.000Z",
        message: {
          id: "msg_2",
          model: "pika/deepseek-v4.1-flash",
          role: "assistant",
          usage: { input_tokens: 1000, cache_read_input_tokens: 9000, cache_creation_input_tokens: 0, output_tokens: 120 },
          content: [{ type: "text", text: "开启接口在 src/club.php 的 openBoss 方法。" }],
        },
      }),
    ];
    writeFileSync(join(claudeDir, `${claudeUuid}.jsonl`), claudeLines.join("\n"), "utf8");

    const reader = new SessionHistoryReader({
      piSessionDir: piDir,
      claudeProjectDir: claudeDir,
      claudeSessionsMapPath: claudeMapPath,
    });

    const all = reader.listSessions();
    expect(all.total).toBe(2);
    // Sorted by updatedAt descending (Claude is newer)
    expect(all.sessions[0]?.source).toBe("claude");
    expect(all.sessions[0]?.sessionId).toBe("code-assistant-1798427658349");
    expect(all.sessions[0]?.channel).toBe("task");
    expect(all.sessions[0]?.messageCount).toBe(3);
    expect(all.sessions[0]?.lastContextTokens).toBe(10000);
    expect(all.sessions[0]?.lastCacheHitRate).toBe(0.9);

    expect(all.sessions[1]?.source).toBe("pi");
    expect(all.sessions[1]?.sessionId).toBe("dingtalk-c2c-1001");
    expect(all.sessions[1]?.channel).toBe("dingtalk");
    expect(all.sessions[1]?.model).toBe("pika/deepseek-v4-flash");
    expect(all.sessions[1]?.messageCount).toBe(2);
    expect(all.sessions[1]?.lastContextTokens).toBe(2000);
    expect(all.sessions[1]?.lastCacheHitRate).toBe(0.9);

    // Filter by source & keyword
    expect(reader.listSessions({ source: "pi" }).total).toBe(1);
    expect(reader.listSessions({ q: "帮会副本" }).total).toBe(1);

    // Detail messages: system prompt & tool_result are excluded, tool calls preserved
    const claudeDetail = reader.getSession("claude", claudeUuid);
    expect(claudeDetail?.messages).toHaveLength(3);
    expect(claudeDetail?.messages[1]?.toolCalls?.[0]?.name).toBe("Read");
    expect(claudeDetail?.messages[2]?.text).toContain("openBoss");

    const piDetail = reader.getSession("pi", "2026-12-25T08-00-00Z_dingtalk-c2c-1001");
    expect(piDetail?.messages).toHaveLength(2);
    expect(piDetail?.messages[1]?.toolCalls?.[0]?.name).toBe("ask_code_assistant");

    // Path traversal rejected
    expect(reader.getSession("pi", "../secret")).toBeUndefined();

    // Stats
    const stats = reader.getStats();
    expect(stats.totalSessions).toBe(2);
    expect(stats.bySource).toEqual({ pi: 1, claude: 1 });
    expect(stats.byChannel).toEqual({ qq: 0, dingtalk: 1, task: 1, other: 0 });
  });

  test("invalidates cached session summary when a jsonl file grows", () => {
    const piFile = join(piDir, "cached.jsonl");
    const line1 = JSON.stringify({ type: "session", id: "dingtalk-c2c-cache", timestamp: "2026-12-28T01:00:00.000Z" });
    const line2 = JSON.stringify({
      type: "message",
      id: "m1",
      timestamp: "2026-12-28T01:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: "first" }] },
    });
    writeFileSync(piFile, `${line1}\n${line2}\n`, "utf8");

    const reader = new SessionHistoryReader({ piSessionDir: piDir, claudeProjectDir: claudeDir });
    expect(reader.listSessions().sessions[0]?.messageCount).toBe(1);

    const line3 = JSON.stringify({
      type: "message",
      id: "m2",
      timestamp: "2026-12-28T01:00:02.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "second" }] },
    });
    writeFileSync(piFile, `${line1}\n${line2}\n${line3}\n`, "utf8");
    expect(reader.listSessions().sessions[0]?.messageCount).toBe(2);
  });

  test("reads Claude sessions from both sandbox and legacy project dirs", () => {
    const home = join(root, "home");
    const claudeCwd = join(root, "workspace");
    const sandboxProjectDir = join(
      home,
      ".claude",
      "projects",
      encodeClaudeCwd(resolveClaudeSandboxCwd(claudeCwd))
    );
    const legacyProjectDir = join(home, ".claude", "projects", encodeClaudeCwd(claudeCwd));
    const sessionsMapDir = join(claudeCwd, ".claude");
    mkdirSync(sandboxProjectDir, { recursive: true });
    mkdirSync(legacyProjectDir, { recursive: true });
    mkdirSync(sessionsMapDir, { recursive: true });

    const sandboxUuid = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const legacyUuid = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    writeFileSync(
      join(sessionsMapDir, "sessions.json"),
      JSON.stringify({
        "code-assistant-sandbox": { uuid: sandboxUuid, initialized: true },
        "code-assistant-legacy": { uuid: legacyUuid, initialized: true },
      }),
      "utf8"
    );

    const makeSessionJsonl = (text: string, ts: string) =>
      [
        JSON.stringify({
          type: "user",
          uuid: "u1",
          timestamp: ts,
          message: { role: "user", content: text },
        }),
      ].join("\n");

    writeFileSync(
      join(sandboxProjectDir, `${sandboxUuid}.jsonl`),
      makeSessionJsonl("new sandbox query", "2026-12-31T04:00:00.000Z"),
      "utf8"
    );
    writeFileSync(
      join(legacyProjectDir, `${legacyUuid}.jsonl`),
      makeSessionJsonl("old legacy query", "2026-12-30T04:00:00.000Z"),
      "utf8"
    );

    const reader = new SessionHistoryReader({ homeDir: home, claudeCwd });
    const list = reader.listSessions({ source: "claude" });
    expect(list.total).toBe(2);
    expect(list.sessions.map((s) => s.sessionId)).toEqual([
      "code-assistant-sandbox",
      "code-assistant-legacy",
    ]);
    expect(reader.getSession("claude", sandboxUuid)?.messages[0]?.text).toBe("new sandbox query");
    expect(reader.getSession("claude", legacyUuid)?.messages[0]?.text).toBe("old legacy query");
  });
});
