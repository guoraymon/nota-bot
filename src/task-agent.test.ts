import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    let seenSynthesisPrompt = "";
    const mainAgent: AgentBridge = {
      ask: (_sid, prompt) => {
        seenSynthesisPrompt = prompt;
        return Promise.resolve(`summary:${prompt.length}`);
      },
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
    expect(seenSynthesisPrompt).toContain("原样保留整个代码块");
    expect(seenSynthesisPrompt).toContain(findings);

    const records = readJsonl(logDir);
    expect(records.map((r) => r.type)).toEqual(["started", "completed"]);
    expect(records[1]?.findingsLength).toBe(findings.length);
    expect(typeof records[1]?.durationMs).toBe("number");
  });

  it("reports missing context when continue=true has no prior completed task", async () => {
    const logDir = makeTempDir();
    const stubAgent: AgentBridge = {
      ask: () => Promise.resolve("fresh result"),
    };
    const controller = createTaskAgentController(stubAgent, { logDir });
    const askTool = controller.tools.find((t) => t.name === "ask_code_assistant")!;

    const ack = await askTool.handler(
      { question: "follow up", continue: true },
      { turnId: "t6", scope: "chat", sessionId: "qq-group-no-prev" }
    );
    expect(ack).toContain("未找到可续接的上次查询上下文");

    await waitFor(() => readJsonl(logDir).length === 2);
    const records = readJsonl(logDir);
    expect(records[0]?.requestedContinue).toBe(true);
    expect(records[0]?.resumed).toBe(false);
  });

  it("resumes the previous completed task session when continue=true", async () => {
    const logDir = makeTempDir();
    const seenTaskIds: string[] = [];
    const stubAgent: AgentBridge = {
      ask: (taskId) => {
        seenTaskIds.push(taskId);
        return Promise.resolve("ok");
      },
    };
    const controller = createTaskAgentController(stubAgent, { logDir });
    const askTool = controller.tools.find((t) => t.name === "ask_code_assistant")!;

    const firstAck = await askTool.handler(
      { question: "initial query" },
      { turnId: "t7", scope: "chat", sessionId: "qq-group-resume" }
    );
    expect(firstAck).toStartWith("已受理：");
    await waitFor(() => readJsonl(logDir).length === 2);

    const secondAck = await askTool.handler(
      { question: "follow up", continue: true },
      { turnId: "t8", scope: "chat", sessionId: "qq-group-resume" }
    );
    expect(secondAck).toStartWith("已受理：");
    await waitFor(() => readJsonl(logDir).length === 4);

    expect(seenTaskIds).toHaveLength(2);
    expect(seenTaskIds[1]).toBe(seenTaskIds[0]);

    const records = readJsonl(logDir);
    expect(records[2]?.requestedContinue).toBe(true);
    expect(records[2]?.resumed).toBe(true);
  });

  it("stages images before source deletion and cleans them up after completion", async () => {
    const logDir = makeTempDir();
    const srcDir = makeTempDir();
    const mediaDir = makeTempDir();
    const srcImage = join(srcDir, "screenshot.png");
    const payload = Buffer.from("fake-png-bytes");
    writeFileSync(srcImage, payload);

    let receivedImages: string[] | undefined;
    let resolveTask!: (value: string) => void;
    const stubAgent: AgentBridge = {
      ask: (_taskId, _prompt, opts) => {
        receivedImages = opts?.images;
        return new Promise<string>((resolve) => {
          resolveTask = resolve;
        });
      },
    };
    const controller = createTaskAgentController(stubAgent, { logDir, mediaDir });
    const askTool = controller.tools.find((t) => t.name === "ask_code_assistant")!;

    await askTool.handler(
      { question: "inspect screenshot" },
      { turnId: "t9", scope: "chat", sessionId: "qq-group-img", images: [srcImage] }
    );

    // Simulate channel finally-block deleting original temp image immediately after main turn finishes.
    rmSync(srcImage, { force: true });
    expect(existsSync(srcImage)).toBe(false);

    expect(receivedImages).toHaveLength(1);
    const stagedPath = receivedImages![0]!;
    expect(stagedPath.startsWith(mediaDir)).toBe(true);
    expect(existsSync(stagedPath)).toBe(true);
    expect(readFileSync(stagedPath)).toEqual(payload);

    resolveTask("done");
    await waitFor(() => readJsonl(logDir).length === 2);
    await waitFor(() => !existsSync(stagedPath));

    const records = readJsonl(logDir);
    expect(records[0]?.imageCount).toBe(1);
  });

  it("preserves storyboard suffix when staging animated images", async () => {
    const logDir = makeTempDir();
    const srcDir = makeTempDir();
    const mediaDir = makeTempDir();
    const srcImage = join(srcDir, "abc-storyboard-3x3-9f.png");
    writeFileSync(srcImage, Buffer.from("fake-sb-png"));

    let receivedImages: string[] | undefined;
    const stubAgent: AgentBridge = {
      ask: (_taskId, _prompt, opts) => {
        receivedImages = opts?.images;
        return Promise.resolve("ok");
      },
    };
    const controller = createTaskAgentController(stubAgent, { logDir, mediaDir });
    const askTool = controller.tools.find((t) => t.name === "ask_code_assistant")!;

    await askTool.handler(
      { question: "inspect animated gif" },
      { turnId: "t-sb", scope: "chat", sessionId: "qq-group-sb", images: [srcImage] }
    );

    expect(receivedImages).toHaveLength(1);
    expect(receivedImages![0]!.endsWith("-storyboard-3x3-9f.png")).toBe(true);
    await waitFor(() => !existsSync(receivedImages![0]!));
  });

  it("preserves video storyboard suffix when staging video frames", async () => {
    const logDir = makeTempDir();
    const srcDir = makeTempDir();
    const mediaDir = makeTempDir();
    const srcImage = join(srcDir, "clip-vstoryboard-2x4-8f-0s-30s.png");
    writeFileSync(srcImage, Buffer.from("fake-vsb-png"));

    let receivedImages: string[] | undefined;
    const stubAgent: AgentBridge = {
      ask: (_taskId, _prompt, opts) => {
        receivedImages = opts?.images;
        return Promise.resolve("ok");
      },
    };
    const controller = createTaskAgentController(stubAgent, { logDir, mediaDir });
    const askTool = controller.tools.find((t) => t.name === "ask_code_assistant")!;

    await askTool.handler(
      { question: "inspect video repro" },
      { turnId: "t-vsb", scope: "chat", sessionId: "qq-group-vsb", images: [srcImage] }
    );

    expect(receivedImages).toHaveLength(1);
    expect(receivedImages![0]!.endsWith("-vstoryboard-2x4-8f-0s-30s.png")).toBe(true);
    await waitFor(() => !existsSync(receivedImages![0]!));
  });

  it("cleans up staged images when a task is cancelled or fails", async () => {
    const logDir = makeTempDir();
    const srcDir = makeTempDir();
    const mediaDir = makeTempDir();
    const srcImage = join(srcDir, "cancel.jpg");
    writeFileSync(srcImage, "jpg-data");

    const seen: string[] = [];
    let callIdx = 0;
    const stubAgent: AgentBridge = {
      ask: (_taskId, _prompt, opts) => {
        seen.push(...(opts?.images ?? []));
        if (callIdx++ === 0) {
          return new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener("abort", () => reject(new TaskAbortedError()), {
              once: true,
            });
          });
        }
        return Promise.reject(new Error("boom"));
      },
    };
    const controller = createTaskAgentController(stubAgent, { logDir, mediaDir });
    const askTool = controller.tools.find((t) => t.name === "ask_code_assistant")!;

    await askTool.handler(
      { question: "will cancel" },
      { turnId: "t10", scope: "chat", sessionId: "qq-group-img-clean", images: [srcImage] }
    );
    expect(seen).toHaveLength(1);
    expect(existsSync(seen[0]!)).toBe(true);
    expect(controller.cancel("qq-group-img-clean")).toBe(true);
    await waitFor(() => !existsSync(seen[0]!));

    await askTool.handler(
      { question: "will fail" },
      { turnId: "t11", scope: "chat", sessionId: "qq-group-img-clean", images: [srcImage] }
    );
    expect(seen).toHaveLength(2);
    await waitFor(() => !existsSync(seen[1]!));
  });

  it("prepends source group name to task prompt when actor.groupName is provided", async () => {
    const logDir = makeTempDir();
    const seenPrompts: string[] = [];
    const stubAgent: AgentBridge = {
      ask: (_taskId, prompt) => {
        seenPrompts.push(prompt);
        return Promise.resolve("ok");
      },
    };
    const controller = createTaskAgentController(stubAgent, { logDir });
    const askTool = controller.tools.find((t) => t.name === "ask_code_assistant")!;

    await askTool.handler(
      { question: "check formula" },
      {
        turnId: "t12",
        scope: "chat",
        sessionId: "dingtalk-group-1",
        actor: { channel: "dingtalk", isGroup: true, groupName: "  项目研发群  " },
      }
    );
    await askTool.handler(
      { question: "check formula without group" },
      {
        turnId: "t13",
        scope: "chat",
        sessionId: "dingtalk-group-2",
        actor: { channel: "dingtalk", isGroup: true, groupName: "   " },
      }
    );
    await askTool.handler(
      { question: "check formula no actor" },
      {
        turnId: "t14",
        scope: "chat",
        sessionId: "dingtalk-c2c-1",
      }
    );

    await waitFor(() => seenPrompts.length === 3);
    expect(seenPrompts[0]).toStartWith("[来源群聊: 项目研发群]\n\ncheck formula\n\n[核查提示：");
    expect(seenPrompts[1]).toStartWith("check formula without group\n\n[核查提示：");
    expect(seenPrompts[2]).toStartWith("check formula no actor\n\n[核查提示：");

    const records = readJsonl(logDir);
    const started = records.filter((r) => r.type === "started");
    expect(started[0]?.questionPreview).toBe("check formula");
    expect(started[1]?.questionPreview).toBe("check formula without group");
    expect(started[2]?.questionPreview).toBe("check formula no actor");
  });

  it("logs numTurns and costUsd for completed runs and handles max_budget failures", async () => {
    const logDir = makeTempDir();
    let call = 0;
    const stubAgent: AgentBridge = {
      ask: (_taskId, _prompt, opts) => {
        call++;
        if (call === 1) {
          opts?.onRunMetrics?.({ numTurns: 6, costUsd: 0.35, subtype: "success" });
          return Promise.resolve("all good");
        }
        return Promise.reject(
          new TaskExecutionError("max_budget", "Reached max budget", 0, {
            numTurns: 14,
            costUsd: 1.5,
            subtype: "error_max_budget_usd",
          })
        );
      },
    };
    const controller = createTaskAgentController(stubAgent, { logDir });
    const askTool = controller.tools.find((t) => t.name === "ask_code_assistant")!;
    const messages: string[] = [];

    await askTool.handler(
      { question: "ok query" },
      { turnId: "t15", scope: "chat", sessionId: "qq-metrics-ok" }
    );
    await waitFor(() => readJsonl(logDir).length === 2);

    await askTool.handler(
      { question: "budget query" },
      {
        turnId: "t16",
        scope: "chat",
        sessionId: "qq-metrics-budget",
        onProgress: (text) => {
          messages.push(text);
        },
      }
    );
    await waitFor(() => messages.length === 1);
    expect(messages[0]).toContain("预算上限");

    const records = readJsonl(logDir);
    expect(records[1]?.type).toBe("completed");
    expect(records[1]?.numTurns).toBe(6);
    expect(records[1]?.costUsd).toBe(0.35);
    expect(records[3]?.type).toBe("failed");
    expect(records[3]?.errorKind).toBe("max_budget");
    expect(records[3]?.numTurns).toBe(14);
    expect(records[3]?.costUsd).toBe(1.5);
  });

  it("synthesizes background failure through mainAgent when attached", async () => {
    const logDir = makeTempDir();
    const stubAgent: AgentBridge = {
      ask: () => Promise.reject(new TaskExecutionError("max_turns", "Reached max turns (30)", 0)),
    };
    let seenSessionId = "";
    let seenPrompt = "";
    const mainAgent: AgentBridge = {
      ask: (sid, prompt) => {
        seenSessionId = sid;
        seenPrompt = prompt;
        return Promise.resolve("小怜刚查到轮次上限停下了，能再给点线索吗？");
      },
    };
    const registered: string[] = [];
    const unregistered: string[] = [];
    const fakeToolServer = {
      registerTurn: (turnId: string) => {
        registered.push(turnId);
      },
      unregisterTurn: (turnId: string) => {
        unregistered.push(turnId);
      },
    } as unknown as HostToolServer;

    const controller = createTaskAgentController(stubAgent, { logDir });
    controller.attachMain(mainAgent, fakeToolServer);
    const askTool = controller.tools.find((t) => t.name === "ask_code_assistant")!;
    const messages: string[] = [];

    await askTool.handler(
      { question: "find missing banner" },
      {
        turnId: "t17",
        scope: "chat",
        sessionId: "qq-synth-fail",
        onProgress: (text) => {
          messages.push(text);
        },
      }
    );

    await waitFor(() => messages.length === 1);
    expect(seenSessionId).toBe("qq-synth-fail");
    expect(seenPrompt).toContain("当前已无正在运行的后台查询任务");
    expect(seenPrompt).toContain("轮次达到上限");
    expect(messages[0]).toBe("小怜刚查到轮次上限停下了，能再给点线索吗？");
    expect(registered).toHaveLength(1);
    expect(unregistered).toEqual(registered);
  });

  it("falls back to static failure reply if mainAgent synthesis throws", async () => {
    const logDir = makeTempDir();
    const stubAgent: AgentBridge = {
      ask: () => Promise.reject(new TaskExecutionError("timeout", "claude CLI timed out")),
    };
    const mainAgent: AgentBridge = {
      ask: () => Promise.reject(new Error("pi unavailable")),
    };
    const unregistered: string[] = [];
    const fakeToolServer = {
      registerTurn: () => undefined,
      unregisterTurn: (turnId: string) => {
        unregistered.push(turnId);
      },
    } as unknown as HostToolServer;

    const controller = createTaskAgentController(stubAgent, { logDir });
    controller.attachMain(mainAgent, fakeToolServer);
    const askTool = controller.tools.find((t) => t.name === "ask_code_assistant")!;
    const messages: string[] = [];

    await askTool.handler(
      { question: "slow lookup" },
      {
        turnId: "t18",
        scope: "chat",
        sessionId: "qq-synth-fallback",
        onProgress: (text) => {
          messages.push(text);
        },
      }
    );

    await waitFor(() => messages.length === 1);
    expect(messages[0]).toContain("超时了");
    expect(unregistered).toHaveLength(1);
  });

  it("emits onSubtaskNotice only when creationNotice is configured", async () => {
    const logDir = makeTempDir();
    const stubAgent: AgentBridge = { ask: () => Promise.resolve("ok") };

    const withoutNotice = createTaskAgentController(stubAgent, { logDir });
    const noticesA: string[] = [];
    await withoutNotice.tools.find((t) => t.name === "ask_code_assistant")!.handler(
      { question: "q1" },
      { turnId: "t19", scope: "chat", sessionId: "s-no-notice", onSubtaskNotice: (n) => noticesA.push(n) }
    );
    expect(noticesA).toEqual([]);

    const withNotice = createTaskAgentController(stubAgent, {
      logDir,
      creationNotice: "  [后台助手已上线]  ",
    });
    const noticesB: string[] = [];
    await withNotice.tools.find((t) => t.name === "ask_code_assistant")!.handler(
      { question: "q2" },
      { turnId: "t20", scope: "chat", sessionId: "s-with-notice", onSubtaskNotice: (n) => noticesB.push(n) }
    );
    expect(noticesB).toEqual(["[后台助手已上线]"]);
  });
});
