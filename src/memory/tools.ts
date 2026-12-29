import type { AgentActorContext } from "../agent-bridge";
import type { McpToolDefinition } from "../mcp/host-tool-server";
import type { MemoryStore } from "./store";
import type { MemoryActor, MemoryChannel, MemoryTarget, MemoryView } from "./types";

export interface MemoryTurnContext {
  readonly actor: MemoryActor;
  readonly view: MemoryView;
}

export function inferMemoryContext(sessionId: string, meta?: AgentActorContext): MemoryTurnContext {
  if (meta) {
    const actor: MemoryActor = {
      channel: meta.channel,
      sessionId,
      isGroup: meta.isGroup,
      userId: meta.userId,
      isOwner: meta.isOwner,
    };
    const view: MemoryView = {
      channel: meta.channel,
      sessionId,
      isGroup: meta.isGroup,
      userId: meta.isGroup ? undefined : meta.userId,
    };
    return { actor, view };
  }

  let channel: MemoryChannel = "other";
  let isGroup = false;
  let userId: string | undefined;

  if (sessionId.startsWith("qq-c2c-")) {
    channel = "qq";
    userId = sessionId.slice("qq-c2c-".length) || undefined;
  } else if (sessionId.startsWith("qq-group-")) {
    channel = "qq";
    isGroup = true;
  } else if (sessionId.startsWith("dingtalk-c2c-")) {
    channel = "dingtalk";
    userId = sessionId.slice("dingtalk-c2c-".length) || undefined;
  } else if (sessionId.startsWith("dingtalk-group-")) {
    channel = "dingtalk";
    isGroup = true;
  }

  return {
    actor: { channel, sessionId, isGroup, userId },
    view: { channel, sessionId, isGroup, userId: isGroup ? undefined : userId },
  };
}

export function createMemoryTools(
  store: MemoryStore,
  getContext: () => MemoryTurnContext | undefined
): McpToolDefinition[] {
  return [
    {
      name: "memory_save",
      scopes: ["chat"],
      description:
        "Save a concise, durable fact (user preference, recurring convention, project background) to long-term memory so it persists across /new or /reset. Do not save transient chit-chat or secrets.",
      inputSchema: {
        type: "object",
        properties: {
          content: {
            type: "string",
            description: "Concise fact to remember (1-500 chars).",
          },
          target: {
            type: "string",
            enum: ["self", "conversation", "bot"],
            description:
              "Who this fact is about: 'self' (current speaker, default in private chat), 'conversation' (current group/chat, default in group chat), or 'bot' (global bot rule, owner-only).",
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description: "Optional short tags (up to 5) to help future search.",
          },
        },
        required: ["content"],
        additionalProperties: false,
      },
      handler: (args, turnCtx) => {
        const ctx = turnCtx?.memoryContext ?? getContext();
        if (!ctx) {
          return "当前缺少会话上下文，无法保存记忆。";
        }
        const content = typeof args.content === "string" ? args.content : "";
        const target =
          args.target === "self" || args.target === "conversation" || args.target === "bot"
            ? (args.target as MemoryTarget)
            : undefined;
        const tags = Array.isArray(args.tags)
          ? args.tags.filter((t): t is string => typeof t === "string")
          : undefined;

        const res = store.save({
          actor: ctx.actor,
          content,
          target,
          tags,
          via: "tool",
        });

        if (!res.ok) {
          return `保存记忆失败：${res.error}`;
        }
        return `已保存记忆 (${res.fact.id})：${res.fact.content}`;
      },
    },
    {
      name: "memory_search",
      scopes: ["chat", "scheduled"],
      description:
        "Search long-term memory visible in the current chat by keywords or tags. Call this when the user asks whether you remember something or when prior context may help.",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Keywords or tags to search for (space-separated). Leave empty to list recent visible memories.",
          },
          limit: {
            type: "number",
            description: "Maximum number of results to return (default 8, max 20).",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      handler: (args, turnCtx) => {
        const ctx = turnCtx?.memoryContext ?? getContext();
        if (!ctx) {
          return "当前缺少会话上下文，无法检索记忆。";
        }
        const query = typeof args.query === "string" ? args.query : "";
        const rawLimit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.floor(args.limit) : 8;
        const limit = Math.max(1, Math.min(20, rawLimit));

        const hits = store.search(ctx.view, query, limit);
        if (hits.length === 0) {
          return "未找到相关的长期记忆。";
        }
        return hits
          .map((f) => {
            const tags = f.tags.length > 0 ? ` [${f.tags.join(", ")}]` : "";
            return `- (${f.id}) ${f.content}${tags}`;
          })
          .join("\n");
      },
    },
    {
      name: "memory_forget",
      scopes: ["chat"],
      description:
        "Revoke (forget) an outdated or incorrect memory by its ID (e.g. mem_a1b2c3d4). Search first if you do not know the ID.",
      inputSchema: {
        type: "object",
        properties: {
          id: {
            type: "string",
            description: "The memory ID to forget.",
          },
        },
        required: ["id"],
        additionalProperties: false,
      },
      annotations: { destructiveHint: true },
      handler: (args, turnCtx) => {
        const ctx = turnCtx?.memoryContext ?? getContext();
        if (!ctx) {
          return "当前缺少会话上下文，无法遗忘记忆。";
        }
        const id = typeof args.id === "string" ? args.id.trim() : "";
        if (!id) {
          return "请提供要遗忘的记忆 ID。";
        }
        const res = store.forget(ctx.actor, id);
        if (!res.ok) {
          return `遗忘记忆失败：${res.error}`;
        }
        return `已遗忘记忆：${id}`;
      },
    },
  ];
}
