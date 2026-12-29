import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskAbortedError, TaskExecutionError, type AgentBridge } from "./agent-bridge";
import type { HostToolServer, McpTurnContext } from "./mcp/host-tool-server";
import { createTaskAgentController } from "./task-agent";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nota-task-agent-test-"));
  tempDirs.push(dir);
  return dir;
}

function readJsonl(dir: string): Array<Record<string, unknown>> {
  const files = readdirSync(dir).filter((f) => f.startsWith("task-agent-") && f.endsWith(".jsonl"));
  expect(files).toHaveLength(1);
  const content = readFileSync(join(dir, files[0]!), "utf8").trim();
  return content.split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await Bun.sleep(10);
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("createTaskAgentController", () => {
  it("sends max_turns reply and logs started + failed events", async () => {
    const logDir = makeTempDir();
    const stubAgent: AgentBridge = {
      ask: () => Promise.reject(new TaskExecutionError("max_turns", "Reached max turns (30)", 1)),
    };
    const controller = createTaskAgentController(stubAgent, {
      logDir,
      nowProvider: () => new Date("2026-12-29T17:10:00+08:00"),
    });
    const askTool = controller.tools.find((t) => t.name === "ask_code_assistant")!;
    const messages: string[] = [];
    const turnCtx: McpTurnContext = {
      turnId: "t1",
      scope: "chat",
      sessionId: "qq-group-test",
      onProgress: (text) => {
        messages.push(text);
      },
    };

    const ack = await askTool.handler({ question: "locate undefined text" }, turnCtx);
    expect(ack).toContain("已受理");

    await waitFor(() => messages.length === 1);
    expect(messages[0]).toContain("轮次达到上限");

    const records = readJsonl(logDir);
    expect(records.map((r) => r.type)).toEqual(["started", "failed"]);
    expect(records[0]?.sessionId).toBe("qq-group-test");
    expect(records[1]?.errorKind).toBe("max_turns");
    expect(records[1]?.error).toBe("Reached max turns (30)");
  });

  it("sends timeout reply and logs errorKind timeout", async () => {
    const logDir = makeTempDir();
    const stubAgent: AgentBridge = {
      ask: () => Promise.reject(new TaskExecutionError("timeout", "claude CLI timed out after 600000ms")),
    };
    const controller = createTaskAgentController(stubAgent, { logDir });
    const askTool = controller.tools.find((t) => t.name === "ask_code_assistant")!;
    const messages: string[] = [];

    await askTool.handler(
      { question: "slow lookup" },
      {
        turnId: "t2",
        scope: "chat",
        sessionId: "qq-group-timeout",
        onProgress: (text) => {
          messages.push(text);
        },
      }
    );

    await waitFor(() => messages.length === 1);
    expect(messages[0]).toContain("超时了");

    const records = readJsonl(logDir);
    expect(records.map((r) => r.type)).toEqual(["started", "failed"]);
    expect(records[1]?.errorKind).toBe("timeout");
  });

  it("sends fallback reply and logs errorKind cli_error for generic errors", async () => {
    const logDir = makeTempDir();
    const stubAgent: AgentBridge = {
      ask: () => Promise.reject(new Error("boom")),
    };
    const controller = createTaskAgentController(stubAgent, { logDir });
    const askTool = controller.tools.find((t) => t.name === "ask_code_assistant")!;
    const messages: string[] = [];

    await askTool.handler(
      { question: "broken lookup" },
      {
        turnId: "t3",
        scope: "chat",
        sessionId: "qq-group-err",
        onProgress: (text) => {
          messages.push(text);
        },
      }
    );

    await waitFor(() => messages.length === 1);
    expect(messages[0]).toContain("出了点状况");

    const records = readJsonl(logDir);
    expect(records.map((r) => r.type)).toEqual(["started", "failed"]);
    expect(records[1]?.errorKind).toBe("cli_error");
    expect(records[1]?.error).toBe("boom");
  });

  it("logs cancelled and sends no error message when cancelled", async () => {
    const logDir = makeTempDir();
    const stubAgent: AgentBridge = {
      ask: (_sid, _prompt, opts) =>
        new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => reject(new TaskAbortedError()), { once: true });
        }),
    };
    const controller = createTaskAgentController(stubAgent, { logDir });
    const askTool = controller.tools.find((t) => t.name === "ask_code_assistant")!;
    const messages: string[] = [];

    await askTool.handler(
      { question: "long lookup" },
      {
        turnId: "t4",
        scope: "chat",
        sessionId: "qq-group-cancel",
        onProgress: (text) => {
          messages.push(text);
        },
      }
    );

    expect(controller.cancel("qq-group-cancel")).toBe(true);
    await Bun.sleep(30);
    expect(messages).toHaveLength(0);

    const records = readJsonl(logDir);
    expect(records.map((r) => r.type)).toEqual(["started", "cancelled"]);
    expect(typeof records[1]?.durationMs).toBe("number");
  });

  it("logs completed with findingsLength and durationMs", async () => {
    const logDir = makeTempDir();
    const findings = "Located handler in Foo.php:42";
    const stubAgent: AgentBridge = {
      ask: () => Promise.resolve(findings),
    };
    const mainAgent: AgentBridge = {
      ask: (_sid, prompt) => Promise.resolve(`summary:${prompt.length}`),
    };
    const fakeToolServer = {
      registerTurn: () => undefined,
      unregisterTurn: () => undefined,
    } as unknown as HostToolServer;

    const controller = createTaskAgentController(stubAgent, { logDir });
    controller.attachMain(mainAgent, fakeToolServer);
    const askTool = controller.tools.find((t) => t.name === "ask_code_assistant")!;
    const messages: string[] = [];

    await askTool.handler(
      { question: "find handler" },
      {
        turnId: "t5",
        scope: "chat",
        sessionId: "qq-group-ok",
        onProgress: (text) => {
          messages.push(text);
        },
      }
    );

    await waitFor(() => messages.length === 1);
    expect(messages[0]).toStartWith("summary:");

    const records = readJsonl(logDir);
    expect(records.map((r) => r.type)).toEqual(["started", "completed"]);
    expect(records[1]?.findingsLength).toBe(findings.length);
    expect(typeof records[1]?.durationMs).toBe("number");
  });
});
