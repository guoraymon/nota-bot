import type { SafetyGuard } from "./safety";

export interface PiBridgeOptions {
  bin?: string;
  cwd?: string;
  model?: string;
  sessionDir?: string;
  systemPromptFile?: string;
  noTools?: boolean;
  tools?: string[];
  timeoutMs?: number;
  safety?: SafetyGuard;
}

export interface PiAskOptions {
  systemPromptFile?: string;
}

export class PiBridge {
  private readonly bin: string;
  private readonly cwd: string;
  private readonly model?: string;
  private readonly sessionDir?: string;
  private readonly systemPromptFile?: string;
  private readonly noTools: boolean;
  private readonly tools?: string[];
  private readonly timeoutMs: number;
  private readonly safety?: SafetyGuard;
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(options: PiBridgeOptions = {}) {
    this.bin = options.bin ?? Bun.which("pi") ?? "pi";
    this.cwd = options.cwd ?? process.cwd();
    this.model = options.model;
    this.sessionDir = options.sessionDir;
    this.systemPromptFile = options.systemPromptFile;
    this.noTools = options.noTools ?? true;
    this.tools = options.tools;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.safety = options.safety;
  }

  /**
   * Send a prompt to `pi -p` bound to a per-user session ID.
   * Requests for the same sessionId are serialized to avoid session file races.
   */
  ask(sessionId: string, prompt: string, options: PiAskOptions = {}): Promise<string> {
    const inbound = this.safety?.checkInbound(prompt);
    if (inbound && !inbound.allowed) {
      console.warn(`[Safety] blocked inbound for ${sessionId}: ${inbound.reason}`);
      return Promise.resolve(inbound.replyText ?? "这个话题不太方便聊。");
    }

    const prev = this.queues.get(sessionId) ?? Promise.resolve();
    const task = prev
      .catch(() => undefined)
      .then(() => this.run(sessionId, prompt, options));

    this.queues.set(sessionId, task);
    task.finally(() => {
      if (this.queues.get(sessionId) === task) {
        this.queues.delete(sessionId);
      }
    });

    return task;
  }

  private async run(sessionId: string, prompt: string, options: PiAskOptions): Promise<string> {
    const args = ["-p", "--session-id", sessionId];
    if (this.model) {
      args.push("--model", this.model);
    }
    if (this.sessionDir) {
      args.push("--session-dir", this.sessionDir);
    }
    const promptFile = options.systemPromptFile ?? this.systemPromptFile;
    if (promptFile) {
      args.push("--append-system-prompt", promptFile);
    }
    const guardrail = this.safety?.guardrailPrompt;
    if (guardrail) {
      args.push("--append-system-prompt", guardrail);
    }
    if (this.tools && this.tools.length > 0) {
      args.push("--tools", this.tools.join(","));
    } else if (this.noTools) {
      args.push("--no-tools", "--no-mcp");
    }
    args.push("--", prompt);

    const proc = Bun.spawn([this.bin, ...args], {
      cwd: this.cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, this.timeoutMs);

    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);

      if (timedOut) {
        throw new Error(`pi CLI timed out after ${this.timeoutMs}ms`);
      }

      if (exitCode !== 0) {
        const detail = stderr.trim() || stdout.trim() || `exit code ${exitCode}`;
        throw new Error(`pi CLI failed (${exitCode}): ${detail}`);
      }

      const reply = stdout.trim() || "(空回复)";
      const outbound = this.safety?.checkOutbound(reply);
      if (outbound && !outbound.allowed) {
        console.warn(`[Safety] blocked outbound for ${sessionId}: ${outbound.reason}`);
        return outbound.replyText ?? "这个话题不太方便聊。";
      }
      return reply;
    } finally {
      clearTimeout(timer);
    }
  }
}
