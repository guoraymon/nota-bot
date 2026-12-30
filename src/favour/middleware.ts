import { randomUUID } from "node:crypto";
import type { AgentAskOptions, AgentBridge } from "../agent-bridge";
import { extractFavourDirectives, levelOf, renderFavourContext } from "./rules";
import type { FavourStore } from "./store";
import type { FavourKey } from "./types";

export interface FavourMiddlewareOptions {
  readonly store: FavourStore;
  readonly logger?: {
    log: (msg: string) => void;
  };
}

/**
 * Wraps an AgentBridge to:
 * 1. Inject the current speaker's <favour> level block on first encounter in a session,
 *    on level change, or every turn when the level enables cold handling.
 * 2. Parse and strip trailing [favour:delta|reason] and [skip_reply] directives from replies.
 * 3. Persist clamped favour adjustments (at most once per turnId) and return "" on [skip_reply].
 */
export class FavourMiddleware {
  private readonly store: FavourStore;
  private readonly logger: { log: (msg: string) => void };
  private readonly sentLevels = new Map<string, string>();

  constructor(options: FavourMiddlewareOptions) {
    this.store = options.store;
    this.logger = options.logger ?? console;
  }

  resetSession(sessionId: string): void {
    const prefix = `${sessionId}::`;
    for (const key of this.sentLevels.keys()) {
      if (key.startsWith(prefix)) {
        this.sentLevels.delete(key);
      }
    }
  }

  wrap(agent: AgentBridge): AgentBridge {
    return {
      ask: async (sessionId: string, prompt: string, options?: AgentAskOptions): Promise<string> => {
        const trimmed = prompt.trim();
        if (trimmed === "/new" || trimmed === "/reset") {
          this.resetSession(sessionId);
          return agent.ask(sessionId, prompt, options);
        }

        const actor = options?.actor;
        if (
          options?.ephemeral ||
          options?.bare ||
          trimmed === "/cancel" ||
          trimmed === "/stop" ||
          !actor?.userId
        ) {
          return agent.ask(sessionId, prompt, options);
        }

        const key: FavourKey = {
          channel: actor.channel,
          userId: actor.userId,
        };
        const turnId = options?.turnId ?? randomUUID();
        const record = this.store.ensure(key, actor.userName);
        const level = levelOf(record.score, this.store.options.levels);
        const levelSig = `${level.min}:${level.max}`;
        const isBaseline =
          !level.cold &&
          this.store.options.initial >= level.min &&
          this.store.options.initial <= level.max;
        const cacheKey = `${sessionId}::${key.channel}::${key.userId}`;
        const prevSig = this.sentLevels.get(cacheKey);
        const shouldInject = level.cold
          ? true
          : prevSig === undefined
            ? !isBaseline
            : prevSig !== levelSig;

        const effectivePrompt = shouldInject ? `${renderFavourContext(level)}\n\n${prompt}` : prompt;
        const rawReply = await agent.ask(sessionId, effectivePrompt, { ...options, turnId });

        // Record the level that was actually sent for this turn so any level jump
        // triggered by this turn's delta will be re-injected on the next turn.
        this.sentLevels.set(cacheKey, levelSig);

        const parsed = extractFavourDirectives(rawReply);
        if (parsed.delta !== undefined && parsed.delta !== 0) {
          const result = this.store.applyTurn(key, {
            delta: parsed.delta,
            reason: parsed.reason,
            turnId,
            displayName: actor.userName,
          });
          if (result.ok) {
            const sign = result.clampedDelta >= 0 ? "+" : "";
            const nameLabel = actor.userName ? ` (${actor.userName})` : "";
            this.logger.log(
              `[Favour] ${key.channel}:${key.userId}${nameLabel} ${result.before.score} -> ${result.after.score} (${sign}${result.clampedDelta})${parsed.reason ? ` reason=${parsed.reason}` : ""}`
            );
          }
        }

        if (parsed.skipReply) {
          const nameLabel = actor.userName ? ` (${actor.userName})` : "";
          this.logger.log(
            `[Favour] skipped reply for ${key.channel}:${key.userId}${nameLabel} in ${sessionId}`
          );
          return "";
        }

        return parsed.text;
      },
    };
  }
}
