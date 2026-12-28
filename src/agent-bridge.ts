export class TaskAbortedError extends Error {
  constructor(message = "Task aborted") {
    super(message);
    this.name = "AbortError";
  }
}

export function isAbortError(err: unknown): boolean {
  return err instanceof TaskAbortedError || (err instanceof Error && err.name === "AbortError");
}

export interface AgentAskOptions {
  systemPromptFile?: string;
  onProgress?: (text: string) => void | Promise<void>;
  images?: string[];
  signal?: AbortSignal;
}

export interface AgentBridge {
  ask(sessionId: string, prompt: string, options?: AgentAskOptions): Promise<string>;
}
