export interface AgentAskOptions {
  systemPromptFile?: string;
  onProgress?: (text: string) => void | Promise<void>;
  images?: string[];
}

export interface AgentBridge {
  ask(sessionId: string, prompt: string, options?: AgentAskOptions): Promise<string>;
}
