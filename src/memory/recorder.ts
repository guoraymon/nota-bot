import type { AgentActorContext, AgentAskOptions, AgentBridge } from "../agent-bridge";
import { cleanTurnBotReply, cleanTurnUserText } from "./rules";
import type { MemoryStore } from "./store";
import { inferMemoryContext } from "./tools";

const SKIP_COMMANDS = new Set(["/new", "/reset", "/cancel", "/stop", "/id"]);

export interface MemoryTurnRecorderOptions {
  readonly store: MemoryStore;
  readonly logger?: {
    warn: (msg: string, ...args: unknown[]) => void;
  };
}

/**
 * Wraps an AgentBridge to record completed non-ephemeral chat turns into memory_turns
 * for background consolidation. Errors during archival never fail the user reply.
 */
export class MemoryTurnRecorder {
  private readonly store: MemoryStore;
  private readonly logger: { warn: (msg: string, ...args: unknown[]) => void };

  constructor(options: MemoryTurnRecorderOptions) {
    this.store = options.store;
    this.logger = options.logger ?? console;
  }

  private recordBotOnlyTurn(
    sessionId: string,
    rawReply: string,
    actor?: AgentActorContext
  ): void {
    try {
      const botReply = cleanTurnBotReply(rawReply);
      if (!botReply) {
        return;
      }
      const inferred = actor ? undefined : inferMemoryContext(sessionId).actor;
      const channel = actor?.channel ?? inferred?.channel ?? "other";
      const isGroup = actor?.isGroup ?? inferred?.isGroup ?? false;

      this.store.appendTurn({
        sessionId,
        channel,
        isGroup,
        kind: "chat",
        userText: "",
        botReply,
      });
    } catch (err) {
      this.logger.warn(`[MemoryRecorder] failed to record async reply for ${sessionId}:`, err);
    }
  }

  wrap(agent: AgentBridge): AgentBridge {
    return {
      ask: async (sessionId: string, prompt: string, options?: AgentAskOptions): Promise<string> => {
        const trimmed = prompt.trim();
        const shouldRecord =
          !options?.ephemeral && !options?.bare && !SKIP_COMMANDS.has(trimmed);
        const originalOnProgress = options?.onProgress;
        const effectiveOptions =
          shouldRecord && originalOnProgress
            ? {
                ...options,
                onProgress: async (text: string) => {
                  await originalOnProgress(text);
                  this.recordBotOnlyTurn(sessionId, text, options.actor);
                },
              }
            : options;

        const reply = await agent.ask(sessionId, prompt, effectiveOptions);
        if (!shouldRecord) {
          return reply;
        }

        try {
          const userText = cleanTurnUserText(prompt);
          const botReply = cleanTurnBotReply(reply);
          if (!userText && !botReply) {
            return reply;
          }
          const actor = options?.actor;
          const inferred = actor ? undefined : inferMemoryContext(sessionId).actor;
          const channel = actor?.channel ?? inferred?.channel ?? "other";
          const isGroup = actor?.isGroup ?? inferred?.isGroup ?? false;
          const speakerId = actor?.userId ?? inferred?.userId;
          const speakerName = actor?.userName;

          this.store.appendTurn({
            sessionId,
            channel,
            isGroup,
            kind: "chat",
            speakerId,
            speakerName,
            mentions: actor?.mentions,
            userText,
            botReply,
          });
        } catch (err) {
          this.logger.warn(`[MemoryRecorder] failed to record turn for ${sessionId}:`, err);
        }

        return reply;
      },
    };
  }
}
