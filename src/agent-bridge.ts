import type { DeliveryTarget } from "./scheduler/types";

export class TaskAbortedError extends Error {
  constructor(message = "Task aborted") {
    super(message);
    this.name = "AbortError";
  }
}

export function isAbortError(err: unknown): boolean {
  return err instanceof TaskAbortedError || (err instanceof Error && err.name === "AbortError");
}

export interface AgentRunMetrics {
  readonly numTurns?: number;
  readonly costUsd?: number;
  readonly subtype?: string;
}

export type TaskFailureKind = "max_turns" | "max_budget" | "timeout" | "cli_error";

export class TaskExecutionError extends Error {
  readonly kind: TaskFailureKind;
  readonly exitCode?: number;
  readonly metrics?: AgentRunMetrics;

  constructor(
    kind: TaskFailureKind,
    message: string,
    exitCode?: number,
    metrics?: AgentRunMetrics
  ) {
    super(message);
    this.name = "TaskExecutionError";
    this.kind = kind;
    this.exitCode = exitCode;
    this.metrics = metrics;
  }
}

export function classifyTaskError(err: unknown): { kind: TaskFailureKind; detail: string } {
  if (err instanceof TaskExecutionError) {
    return { kind: err.kind, detail: err.message };
  }
  const detail = err instanceof Error ? err.message : String(err);
  if (/reached max turns|max_turns_reached|error_max_turns/i.test(detail)) {
    return { kind: "max_turns", detail };
  }
  if (/max_budget|budget.*exceeded|exceeded.*budget/i.test(detail)) {
    return { kind: "max_budget", detail };
  }
  if (/timed out/i.test(detail)) {
    return { kind: "timeout", detail };
  }
  return { kind: "cli_error", detail };
}

export function killProcessTree(proc: Bun.Subprocess): void {
  if (process.platform === "win32" && proc.pid) {
    try {
      Bun.spawnSync(["taskkill", "/PID", String(proc.pid), "/T", "/F"], {
        stdout: "ignore",
        stderr: "ignore",
      });
      return;
    } catch {
      // fall through to proc.kill()
    }
  }
  proc.kill();
}

export interface AgentActorMention {
  readonly id: string;
  readonly name: string;
}

export interface AgentActorContext {
  channel: "qq" | "dingtalk" | "other";
  isGroup: boolean;
  groupName?: string;
  userId?: string;
  userName?: string;
  isOwner?: boolean;
  deliveryTarget?: DeliveryTarget;
  mentions?: readonly AgentActorMention[];
}

export interface AgentAskOptions {
  systemPromptFile?: string;
  onProgress?: (text: string) => void | Promise<void>;
  /** Called when a background subtask is started during this turn; delivered right after the main confirmation reply. */
  onSubtaskNotice?: (notice: string) => void;
  images?: string[];
  signal?: AbortSignal;
  actor?: AgentActorContext;
  ephemeral?: boolean;
  /** Stateless, tool-free, system-prompt-free call (e.g. lightweight group interjection judge). */
  bare?: boolean;
  turnId?: string;
  /** Override subprocess working directory for this call only (e.g. isolated git worktree). */
  cwd?: string;
  /** Override allowed tools list for this call only. */
  allowedTools?: readonly string[];
  /** Optional callback receiving structured run metrics (turns, cost, subtype). */
  onRunMetrics?: (metrics: AgentRunMetrics) => void;
}

export interface AgentBridge {
  ask(sessionId: string, prompt: string, options?: AgentAskOptions): Promise<string>;
}
