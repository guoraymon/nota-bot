import type { AgentRunMetrics } from "../agent-bridge";

export interface WebSearchParams {
  query: string;
  focus?: string;
}

export interface WebFetchParams {
  url: string;
  focus?: string;
  maxChars?: number;
}

export interface WebResearchParams {
  question: string;
  urls?: readonly string[];
  signal?: AbortSignal;
  onRunMetrics?: (metrics: AgentRunMetrics) => void;
}

export interface WebProvider {
  search(params: WebSearchParams): Promise<string>;
  fetch(params: WebFetchParams): Promise<string>;
  research(params: WebResearchParams): Promise<string>;
}
