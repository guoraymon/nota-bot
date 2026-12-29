import type { AgentAskOptions, AgentBridge } from "../agent-bridge";
import { renderMemoryBlock } from "./rules";
import type { MemoryStore } from "./store";
import { inferMemoryContext } from "./tools";

export interface MemorySnapshotInjectorOptions {
  readonly store: MemoryStore;
  readonly limit?: number;
  readonly maxChars?: number;
}

/**
 * Injects visible long-term memory facts once on the first turn of each session
 * to preserve append-only prefix caching while ensuring memories survive /new or /reset.
 */
export class MemorySnapshotInjector {
  private readonly store: MemoryStore;
  private readonly limit: number;
  private readonly maxChars: number;
  private readonly injectedSessions = new Set<string>();

  constructor(options: MemorySnapshotInjectorOptions) {
    this.store = options.store;
    this.limit = options.limit ?? 15;
    this.maxChars = options.maxChars ?? 1500;
  }

  reset(sessionId: string): void {
    this.injectedSessions.delete(sessionId);
  }

  preparePrompt(sessionId: string, prompt: string, options?: AgentAskOptions): { prompt: string; markInjected?: () => void } {
    const trimmed = prompt.trim();
    if (trimmed === "/new" || trimmed === "/reset") {
      this.injectedSessions.delete(sessionId);
      return { prompt };
    }
    if (options?.ephemeral || options?.bare || trimmed === "/cancel" || trimmed === "/stop") {
      return { prompt };
    }
    if (this.injectedSessions.has(sessionId)) {
      return { prompt };
    }

    const memCtx = inferMemoryContext(sessionId, options?.actor);
    const facts = this.store.listVisible(memCtx.view, this.limit);
    const block = renderMemoryBlock(facts, this.maxChars);
    const markInjected = () => {
      this.injectedSessions.add(sessionId);
    };

    if (!block) {
      return { prompt, markInjected };
    }
    return {
      prompt: `${block}\n\n${prompt}`,
      markInjected,
    };
  }

  wrap(agent: AgentBridge): AgentBridge {
    return {
      ask: async (sessionId, prompt, options) => {
        const prepared = this.preparePrompt(sessionId, prompt, options);
        const reply = await agent.ask(sessionId, prepared.prompt, options);
        prepared.markInjected?.();
        return reply;
      },
    };
  }
}
