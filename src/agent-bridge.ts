export interface AgentAskOptions {
  systemPromptFile?: string;
}

export interface AgentBridge {
  ask(sessionId: string, prompt: string, options?: AgentAskOptions): Promise<string>;
}
