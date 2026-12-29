import {
  FileKVStore,
  GatewayErrorCode,
  QQBot,
  contentSanitizer,
  kvSessionPersistence,
  mentionGate,
  messageFilter,
  type QQBotInboundMessage,
  type ReplyTarget,
} from "@tencent-connect/qqbot-nodejs";
import { ReplyLimiter } from "@tencent-connect/qqbot-nodejs/protocol";
import type { AgentBridge } from "../agent-bridge";
import type { ChannelConfig } from "../config";
import { splitMarkdownChunks } from "../delivery";
import { MessageBatcher } from "../message-batcher";
import type { DeliveryTarget } from "../scheduler/types";
import { createQQLogger } from "./qq-logger";

export const QQ_PASSTHROUGH_COMMANDS = new Set(["/reset", "/new", "/cancel", "/stop"]);
const DEFAULT_MAX_CHUNK_CHARS = 4500;
const DEFAULT_CHUNK_DELAY_MS = 350;

export interface QQChannelOptions {
  channel: ChannelConfig;
  label: string;
  agent: AgentBridge;
  systemPromptFile?: string;
  ownerIds?: readonly string[];
  debounceMs?: number;
  sessionDir?: string;
}

export interface QQChannelHandle {
  stop: () => void | Promise<void>;
  sendProactive: (
    target: Extract<DeliveryTarget, { channel: "qq" }>,
    content: string
  ) => Promise<void>;
}

export interface DeliverQQChunkResult {
  chunkIndex: number;
  chunkCount: number;
  msgId?: string;
  fallbackProactive: boolean;
  ok: boolean;
  error?: string;
  durationMs: number;
}

export interface DeliverQQTextParams {
  content: string;
  replyTarget: ReplyTarget;
  sendText: (target: ReplyTarget, chunk: string) => Promise<unknown>;
  replyLimiter?: ReplyLimiter;
  maxChunkChars?: number;
  chunkDelayMs?: number;
  onChunkResult?: (info: DeliverQQChunkResult) => void;
}

export function sanitizeQQSessionSegment(raw: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, "");
  return cleaned || "default";
}

export function buildQQSessionId(scope: "c2c" | "group", targetId: string): string {
  return scope === "group"
    ? `qq-group-${sanitizeQQSessionSegment(targetId)}`
    : `qq-c2c-${sanitizeQQSessionSegment(targetId)}`;
}

export function formatQQSenderName(author: { id: string; name?: string }): string {
  return author.name?.trim() || author.id.slice(0, 8);
}

export function formatQQPrompt(content: string, isGroup: boolean, senderName: string): string {
  if (isGroup && !QQ_PASSTHROUGH_COMMANDS.has(content)) {
    return `[群成员 ${senderName}]: ${content}`;
  }
  return content;
}

export function formatQQIdReply(params: {
  channelKey: string;
  scope: "c2c" | "group";
  targetId: string;
  authorId: string;
  sessionId: string;
}): string {
  if (params.scope === "group") {
    return [
      "当前 QQ 群聊投递标识：",
      `- channelKey: \`${params.channelKey}\``,
      `- group_openid: \`${params.targetId}\``,
      `- member_openid: \`${params.authorId}\``,
      `- sessionId: \`${params.sessionId}\``,
    ].join("\n");
  }
  return [
    "当前 QQ 私聊投递标识：",
    `- channelKey: \`${params.channelKey}\``,
    `- user_openid: \`${params.targetId}\``,
    `- sessionId: \`${params.sessionId}\``,
  ].join("\n");
}

export async function deliverQQText(params: DeliverQQTextParams): Promise<void> {
  const maxChars = params.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS;
  const delayMs = params.chunkDelayMs ?? DEFAULT_CHUNK_DELAY_MS;
  const chunks = splitMarkdownChunks(params.content, maxChars);
  if (chunks.length === 0) {
    return;
  }

  const proactiveTarget: ReplyTarget = {
    scope: params.replyTarget.scope,
    targetId: params.replyTarget.targetId,
  };

  for (let i = 0; i < chunks.length; i++) {
    if (i > 0 && delayMs > 0) {
      await Bun.sleep(delayMs);
    }

    const chunk = chunks[i]!;
    const startedAt = Date.now();
    const msgId = params.replyTarget.msgId;

    if (!msgId) {
      try {
        await params.sendText(proactiveTarget, chunk);
        params.onChunkResult?.({
          chunkIndex: i,
          chunkCount: chunks.length,
          fallbackProactive: false,
          ok: true,
          durationMs: Date.now() - startedAt,
        });
      } catch (err) {
        params.onChunkResult?.({
          chunkIndex: i,
          chunkCount: chunks.length,
          fallbackProactive: false,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          durationMs: Date.now() - startedAt,
        });
        throw err;
      }
      continue;
    }

    const limitCheck = params.replyLimiter?.checkLimit(msgId);
    if (limitCheck && !limitCheck.allowed) {
      try {
        await params.sendText(proactiveTarget, chunk);
        params.onChunkResult?.({
          chunkIndex: i,
          chunkCount: chunks.length,
          msgId,
          fallbackProactive: true,
          ok: true,
          durationMs: Date.now() - startedAt,
        });
      } catch (err) {
        params.onChunkResult?.({
          chunkIndex: i,
          chunkCount: chunks.length,
          msgId,
          fallbackProactive: true,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          durationMs: Date.now() - startedAt,
        });
        throw err;
      }
      continue;
    }

    try {
      await params.sendText(params.replyTarget, chunk);
      params.replyLimiter?.record(msgId);
      params.onChunkResult?.({
        chunkIndex: i,
        chunkCount: chunks.length,
        msgId,
        fallbackProactive: false,
        ok: true,
        durationMs: Date.now() - startedAt,
      });
    } catch (passiveErr) {
      console.warn(
        `[QQ] passive reply failed for ${params.replyTarget.scope}:${params.replyTarget.targetId} (msgId=${msgId}), falling back to proactive send:`,
        passiveErr
      );
      try {
        await params.sendText(proactiveTarget, chunk);
        params.onChunkResult?.({
          chunkIndex: i,
          chunkCount: chunks.length,
          msgId,
          fallbackProactive: true,
          ok: true,
          durationMs: Date.now() - startedAt,
        });
      } catch (proactiveErr) {
        params.onChunkResult?.({
          chunkIndex: i,
          chunkCount: chunks.length,
          msgId,
          fallbackProactive: true,
          ok: false,
          error: proactiveErr instanceof Error ? proactiveErr.message : String(proactiveErr),
          durationMs: Date.now() - startedAt,
        });
        throw proactiveErr;
      }
    }
  }
}

interface PendingQQItem {
  content: string;
  authorId: string;
  senderName: string;
  isGroup: boolean;
  sessionId: string;
  replyTarget: ReplyTarget;
}

export async function startQQChannel(options: QQChannelOptions): Promise<QQChannelHandle> {
  const { channel, label, agent, systemPromptFile } = options;
  const ownerSet = new Set((options.ownerIds ?? []).map((id) => id.trim()).filter(Boolean));
  const logger = createQQLogger();
  const replyLimiter = new ReplyLimiter();
  const sessionStore = new FileKVStore({
    dir: options.sessionDir ?? ".qq",
    fileName: `session-${sanitizeQQSessionSegment(label)}.json`,
    logger: console,
  });

  const bot = new QQBot({
    appId: channel.id,
    appSecret: channel.secret,
    accountId: label,
    logger: console,
    sessionPersistence: kvSessionPersistence({ store: sessionStore, accountId: label }),
  });

  // 1. Echo filter & deduplication
  bot.use(messageFilter({ skipSelfEcho: true }));

  // 2. Inbound observation logger (before gating so GROUP_MESSAGE_CREATE payloads are visible)
  bot.use(async (ctx, next) => {
    const msg = ctx.message;
    logger.log({
      type: "inbound",
      label,
      rawEventType: msg.rawEventType,
      kind: msg.kind,
      messageId: msg.messageId,
      groupOpenid: msg.groupOpenid,
      authorId: msg.author.id,
      authorName: msg.author.name,
      content: msg.content,
      attachmentCount: msg.attachments?.length ?? 0,
      hasQuote: Boolean(msg.refMsgIdx || msg.msgElements?.length),
      mentionsCount: msg.mentions?.length ?? 0,
    });
    await next();
  });

  // 3. Mention gate (must run before contentSanitizer strips <@!appId>)
  bot.use(
    mentionGate({
      requireMentionInGroup: true,
      onSkip: (ctx, decision) => {
        logger.log({
          type: "inbound_ignored",
          label,
          rawEventType: ctx.message.rawEventType,
          messageId: ctx.message.messageId,
          reason: `mention_gate:${decision.reason}`,
          scope: ctx.message.replyTarget.scope,
        });
      },
    })
  );

  // 4. Content sanitization
  bot.use(contentSanitizer({ stripBotMention: true, parseFaceTags: true }));

  // Gateway lifecycle logging
  bot.on("error", (err) => {
    console.error(`[${label}] QQ gateway error:`, err);
    logger.log({
      type: "gateway_event",
      label,
      event: "error",
      detail: err instanceof Error ? err.message : String(err),
    });
  });

  bot.on("disconnected", (event) => {
    console.warn(`[${label}] QQ gateway disconnected:`, event);
    logger.log({
      type: "gateway_event",
      label,
      event: "disconnected",
      detail: event,
    });
  });

  bot.on("rawEvent", (ctx) => {
    logger.log({
      type: "gateway_event",
      label,
      event: `raw:${ctx.eventType}`,
      detail: ctx.data,
    });
  });

  const sendReplyText = (sessionId: string, replyTarget: ReplyTarget, content: string) =>
    deliverQQText({
      content,
      replyTarget,
      replyLimiter,
      sendText: (target, chunk) => bot.sendText(target, chunk),
      onChunkResult: (info) => {
        logger.log({
          type: "outbound_reply",
          label,
          sessionId,
          scope: replyTarget.scope,
          targetId: replyTarget.targetId,
          msgId: info.msgId,
          fallbackProactive: info.fallbackProactive,
          chunkIndex: info.chunkIndex,
          chunkCount: info.chunkCount,
          ok: info.ok,
          error: info.error,
          durationMs: info.durationMs,
        });
      },
    });

  const dispatch = async (
    item: PendingQQItem,
    batchCount = 1
  ) => {
    const prompt = formatQQPrompt(item.content, item.isGroup, item.senderName);
    const scopeLabel = item.isGroup
      ? `[${label} Group ${sanitizeQQSessionSegment(item.replyTarget.targetId)}]`
      : `[${label} C2C]`;
    console.log(
      `${scopeLabel} ${item.senderName}: ${item.content}${batchCount > 1 ? ` [merged ${batchCount} msg(s)]` : ""}`
    );

    const deliveryTarget: Extract<DeliveryTarget, { channel: "qq" }> = {
      channel: "qq",
      channelKey: label,
      isGroup: item.isGroup,
      targetId: item.replyTarget.targetId,
      systemPromptFile,
    };

    try {
      const reply = await agent.ask(item.sessionId, prompt, {
        systemPromptFile,
        onProgress: async (text) => {
          await sendReplyText(item.sessionId, item.replyTarget, text);
        },
        actor: {
          channel: "qq",
          isGroup: item.isGroup,
          userId: item.authorId,
          isOwner: ownerSet.has(item.authorId),
          deliveryTarget,
        },
      });
      await sendReplyText(item.sessionId, item.replyTarget, reply);
    } catch (err) {
      console.error(`${scopeLabel} agent bridge error for ${item.authorId}:`, err);
      try {
        await sendReplyText(
          item.sessionId,
          item.replyTarget,
          "抱歉，处理消息时出错了，请稍后再试。"
        );
      } catch (replyErr) {
        console.error(`${scopeLabel} failed to send error reply:`, replyErr);
      }
    }
  };

  const batcher = new MessageBatcher<PendingQQItem>({
    debounceMs: options.debounceMs ?? 1500,
    onFlush: async (_key, items) => {
      const latest = items[items.length - 1]!;
      const mergedContent = items.map((i) => i.content).join("\n");
      await dispatch(
        {
          ...latest,
          content: mergedContent,
        },
        items.length
      );
    },
    onError: (key, err) => {
      console.error(`[${label}] batch flush error for ${key}:`, err);
    },
  });

  bot.on("message", async (_ctx, msg: QQBotInboundMessage) => {
    const scope = msg.replyTarget.scope;
    if (scope !== "c2c" && scope !== "group") {
      return;
    }

    const content = msg.content.trim();
    if (!content) {
      logger.log({
        type: "inbound_ignored",
        label,
        rawEventType: msg.rawEventType,
        messageId: msg.messageId,
        reason: "empty_content",
        scope,
      });
      return;
    }

    const isGroup = scope === "group";
    const sessionId = buildQQSessionId(scope, msg.replyTarget.targetId);
    const senderName = formatQQSenderName(msg.author);
    const replyTarget: ReplyTarget = {
      scope,
      targetId: msg.replyTarget.targetId,
      msgId: msg.replyTarget.msgId,
    };

    if (content === "/id") {
      console.log(`[${label} ${isGroup ? "Group" : "C2C"}] ${senderName}: /id`);
      const text = formatQQIdReply({
        channelKey: label,
        scope,
        targetId: replyTarget.targetId,
        authorId: msg.author.id,
        sessionId,
      });
      try {
        await sendReplyText(sessionId, replyTarget, text);
      } catch (err) {
        console.error(`[${label}] failed to reply /id:`, err);
      }
      return;
    }

    const item: PendingQQItem = {
      content,
      authorId: msg.author.id,
      senderName,
      isGroup,
      sessionId,
      replyTarget,
    };

    const batchKey = `${sessionId}::${msg.author.id}`;
    if (QQ_PASSTHROUGH_COMMANDS.has(content)) {
      batcher.cancel(batchKey);
      await dispatch(item, 1);
      return;
    }

    batcher.push(batchKey, item);
  });

  // Non-blocking startup: wait for first ready/resumed event while bot.start() runs in background.
  const abortController = new AbortController();
  let runPromise!: Promise<void>;

  await new Promise<void>((resolveReady, rejectReady) => {
    let settled = false;
    const cleanup = () => {
      bot.off("ready", onReady);
      bot.off("resumed", onResumed);
    };
    const onReady = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveReady();
    };
    const onResumed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveReady();
    };

    bot.on("ready", onReady);
    bot.on("resumed", onResumed);

    runPromise = bot.start(abortController.signal);
    runPromise.then(
      () => {
        if (!settled) {
          settled = true;
          cleanup();
          rejectReady(new Error(`[${label}] QQ gateway exited before becoming ready`));
        }
      },
      (err) => {
        if (!settled) {
          settled = true;
          cleanup();
          rejectReady(err);
          return;
        }
        const code = (err as { code?: string } | undefined)?.code;
        if (code === GatewayErrorCode.FATAL_CLOSE || code === GatewayErrorCode.RETRY_EXHAUSTED) {
          console.error(`[${label}] QQ gateway stopped fatally (${code}):`, err);
        } else {
          console.error(`[${label}] QQ gateway stopped with error:`, err);
        }
        logger.log({
          type: "gateway_event",
          label,
          event: "fatal",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    );
  });

  console.log(`[${label}] QQ channel started (C2C & Group -> agent bridge).`);

  return {
    stop: async () => {
      batcher.stop();
      abortController.abort();
      bot.stop();
      sessionStore.flush();
      await runPromise.catch(() => undefined);
    },
    sendProactive: async (target, content) => {
      const scope = target.isGroup ? "group" : "c2c";
      await deliverQQText({
        content,
        replyTarget: { scope, targetId: target.targetId },
        sendText: (t, chunk) => bot.sendText(t, chunk),
        onChunkResult: (info) => {
          logger.log({
            type: "outbound_proactive",
            label,
            scope,
            targetId: target.targetId,
            chunkIndex: info.chunkIndex,
            chunkCount: info.chunkCount,
            ok: info.ok,
            error: info.error,
            durationMs: info.durationMs,
          });
        },
      });
    },
  };
}
