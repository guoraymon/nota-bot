import { rmSync } from "node:fs";
import {
  FileKVStore,
  GatewayErrorCode,
  MemoryRefIndexStore,
  QQBot,
  contentSanitizer,
  kvSessionPersistence,
  mentionGate,
  messageFilter,
  quoteRef,
  typingIndicator,
  type MentionDecision,
  type QQBotInboundMessage,
  type RefEntry,
  type ReplyTarget,
  type ResolvedQuote,
} from "@tencent-connect/qqbot-nodejs";
import { ReplyLimiter } from "@tencent-connect/qqbot-nodejs/protocol";
import type { AgentBridge } from "../agent-bridge";
import type { ChannelConfig } from "../config";
import { splitMarkdownChunks } from "../delivery";
import { cleanupStaleMedia } from "../dingtalk-api";
import { MessageBatcher } from "../message-batcher";
import type { DeliveryTarget } from "../scheduler/types";
import type { StickerLibrary } from "../stickers";
import { GroupContextBuffer } from "./qq-group-context";
import { GroupConversationGate } from "./qq-interjector";
import { createQQLogger } from "./qq-logger";
import {
  QQ_ALL_COMMANDS,
  QQ_PASSTHROUGH_COMMANDS,
  downloadQQImage,
  extractQQInput,
  mergeQQBatch,
  mergeQQImageUrls,
  normalizeQQMentions,
  resolveQQRawContent,
  type QQBatchItem,
} from "./qq-parser";

export { QQ_PASSTHROUGH_COMMANDS };

const DEFAULT_MAX_CHUNK_CHARS = 4500;
const DEFAULT_CHUNK_DELAY_MS = 350;
const QQ_SKIP_TOKEN_RE = /^\[SKIP\][.。!！]*$/i;
const QQ_EXPLICIT_SKIP_RETRY_PROMPT =
  "[系统提示：上一条消息是在直接 @ 你或叫你，不是免 @ 旁听消息，不能输出 [SKIP]。请针对上一条群成员的话正常自然回复。]";

export interface QQChannelOptions {
  channel: ChannelConfig;
  label: string;
  agent: AgentBridge;
  systemPromptFile?: string;
  stickers?: StickerLibrary;
  ownerIds?: readonly string[];
  triggerNames?: readonly string[];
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

export interface DeliverQQImageResult {
  msgId?: string;
  fallbackProactive: boolean;
  ok: boolean;
  error?: string;
  durationMs: number;
}

export interface DeliverQQImageParams {
  filePath: string;
  replyTarget: ReplyTarget;
  sendImage: (target: ReplyTarget, filePath: string) => Promise<unknown>;
  replyLimiter?: ReplyLimiter;
  onImageResult?: (info: DeliverQQImageResult) => void;
}

export interface DeliverQQReplyParams {
  rawReply: string;
  stickers?: StickerLibrary;
  replyTarget: ReplyTarget;
  sendText: (target: ReplyTarget, chunk: string) => Promise<unknown>;
  sendImage: (target: ReplyTarget, filePath: string) => Promise<unknown>;
  replyLimiter?: ReplyLimiter;
  maxChunkChars?: number;
  chunkDelayMs?: number;
  stickerDelayMs?: number;
  onChunkResult?: (info: DeliverQQChunkResult) => void;
  onImageResult?: (info: DeliverQQImageResult & { stickerName?: string }) => void;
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

export function isQQSkipToken(text: string): boolean {
  return QQ_SKIP_TOKEN_RE.test(text.trim());
}

export function isQQFollowupSkipReply(text: string): boolean {
  return !text.trim() || isQQSkipToken(text);
}

export async function resolveQQAgentReply(params: {
  initialReply: string;
  isFollowup: boolean;
  retryExplicitSkip: () => Promise<string>;
}): Promise<
  | { action: "send"; reply: string }
  | { action: "skip_followup" }
  | { action: "suppress_explicit_skip" }
> {
  if (params.isFollowup) {
    if (isQQFollowupSkipReply(params.initialReply)) {
      return { action: "skip_followup" };
    }
    return { action: "send", reply: params.initialReply };
  }

  if (isQQSkipToken(params.initialReply)) {
    const retried = await params.retryExplicitSkip();
    if (isQQFollowupSkipReply(retried)) {
      return { action: "suppress_explicit_skip" };
    }
    return { action: "send", reply: retried };
  }

  return { action: "send", reply: params.initialReply };
}

export function formatQQPrompt(
  content: string,
  isGroup: boolean,
  senderName: string,
  options?: { wasMentioned?: boolean; isReplyToBot?: boolean }
): string {
  if (isGroup && !QQ_PASSTHROUGH_COMMANDS.has(content)) {
    if (options?.wasMentioned) {
      return `[群成员 ${senderName} (@了你)]: ${content}`;
    }
    if (options?.isReplyToBot) {
      return `[群成员 ${senderName} (回复了你)]: ${content}`;
    }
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

export async function deliverQQImage(params: DeliverQQImageParams): Promise<void> {
  const startedAt = Date.now();
  const msgId = params.replyTarget.msgId;
  const proactiveTarget: ReplyTarget = {
    scope: params.replyTarget.scope,
    targetId: params.replyTarget.targetId,
  };

  if (!msgId) {
    try {
      await params.sendImage(proactiveTarget, params.filePath);
      params.onImageResult?.({
        fallbackProactive: false,
        ok: true,
        durationMs: Date.now() - startedAt,
      });
    } catch (err) {
      params.onImageResult?.({
        fallbackProactive: false,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - startedAt,
      });
      throw err;
    }
    return;
  }

  const limitCheck = params.replyLimiter?.checkLimit(msgId);
  if (limitCheck && !limitCheck.allowed) {
    try {
      await params.sendImage(proactiveTarget, params.filePath);
      params.onImageResult?.({
        msgId,
        fallbackProactive: true,
        ok: true,
        durationMs: Date.now() - startedAt,
      });
    } catch (err) {
      params.onImageResult?.({
        msgId,
        fallbackProactive: true,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - startedAt,
      });
      throw err;
    }
    return;
  }

  try {
    await params.sendImage(params.replyTarget, params.filePath);
    params.replyLimiter?.record(msgId);
    params.onImageResult?.({
      msgId,
      fallbackProactive: false,
      ok: true,
      durationMs: Date.now() - startedAt,
    });
  } catch (passiveErr) {
    console.warn(
      `[QQ] passive image send failed for ${params.replyTarget.scope}:${params.replyTarget.targetId} (msgId=${msgId}), falling back to proactive send:`,
      passiveErr
    );
    try {
      await params.sendImage(proactiveTarget, params.filePath);
      params.onImageResult?.({
        msgId,
        fallbackProactive: true,
        ok: true,
        durationMs: Date.now() - startedAt,
      });
    } catch (proactiveErr) {
      params.onImageResult?.({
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

export async function deliverQQReply(params: DeliverQQReplyParams): Promise<void> {
  const extracted = params.stickers
    ? params.stickers.extract(params.rawReply)
    : { text: params.rawReply };

  if (extracted.text) {
    await deliverQQText({
      content: extracted.text,
      replyTarget: params.replyTarget,
      sendText: params.sendText,
      replyLimiter: params.replyLimiter,
      maxChunkChars: params.maxChunkChars,
      chunkDelayMs: params.chunkDelayMs,
      onChunkResult: params.onChunkResult,
    });
  }

  if (extracted.stickerPath) {
    if (extracted.text) {
      const delayMs = params.stickerDelayMs ?? 0;
      if (delayMs > 0) {
        await Bun.sleep(delayMs);
      }
    }
    try {
      await deliverQQImage({
        filePath: extracted.stickerPath,
        replyTarget: params.replyTarget,
        sendImage: params.sendImage,
        replyLimiter: params.replyLimiter,
        onImageResult: (info) =>
          params.onImageResult?.({ ...info, stickerName: extracted.stickerName }),
      });
    } catch (imgErr) {
      console.error(
        `[QQ] failed to send sticker (${extracted.stickerName ?? extracted.stickerPath}):`,
        imgErr
      );
    }
  }
}

interface PendingQQMeta {
  authorId: string;
  senderName: string;
  isGroup: boolean;
  sessionId: string;
  replyTarget: ReplyTarget;
  messageIds: string[];
  isFollowup?: boolean;
  wasMentioned?: boolean;
  isReplyToBot?: boolean;
}

export async function startQQChannel(options: QQChannelOptions): Promise<QQChannelHandle> {
  const { channel, label, agent, systemPromptFile, stickers } = options;
  const cleanedMedia = cleanupStaleMedia();
  if (cleanedMedia > 0) {
    console.log(`[${label}] cleaned ${cleanedMedia} stale temp media file(s).`);
  }

  const ownerSet = new Set((options.ownerIds ?? []).map((id) => id.trim()).filter(Boolean));
  const logger = createQQLogger();
  const replyLimiter = new ReplyLimiter();
  const refStore = new MemoryRefIndexStore(1000);
  const groupContext = new GroupContextBuffer();
  const conversationGate = new GroupConversationGate({
    triggerNames: options.triggerNames,
  });
  if (options.triggerNames && options.triggerNames.length > 0) {
    console.log(`[${label}] Group trigger name(s): ${options.triggerNames.join(", ")}`);
  }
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

  // Index bot outbound ref_idx so user replies to bot messages trigger implicit mention.
  bot.messageApi.onMessageSent((refIdx, meta) => {
    refStore.set(refIdx, {
      messageId: refIdx,
      senderId: bot.appId,
      senderName: "bot",
      content: (meta.text ?? "").slice(0, 200),
      timestamp: new Date().toISOString(),
      isBot: true,
    });
  });

  // 1. Echo filter & deduplication
  bot.use(messageFilter({ skipSelfEcho: true }));

  // 1b. Typing indicator (C2C only; silently skipped in group chats)
  bot.use(typingIndicator({ keepAlive: false }));

  // 2. Quote recording & resolution
  bot.use(quoteRef({ store: refStore }));

  // 3. Inbound observation logger (before gating so GROUP_MESSAGE_CREATE payloads are visible)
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
      ...(msg.attachments && msg.attachments.length > 0
        ? {
            attachments: msg.attachments.map((att) => ({
              contentType: att.content_type,
              filename: att.filename,
              width: att.width,
              height: att.height,
              size: att.size,
            })),
          }
        : {}),
      hasQuote: Boolean(msg.refMsgIdx || msg.msgElements?.length),
      mentionsCount: msg.mentions?.length ?? 0,
    });
    await next();
  });

  // 4. Mention gate (must run before contentSanitizer strips <@!appId>)
  // passthrough=true lets non-mentioned group messages flow into bot.on("message")
  // so they can populate the group context ring buffer without triggering a reply.
  bot.use(
    mentionGate({
      requireMentionInGroup: true,
      passthrough: true,
      isImplicitMention: (ctx) => {
        const quote = ctx.state.quote as ResolvedQuote | undefined;
        const entry: RefEntry | undefined =
          quote?.entry ?? (ctx.message.refMsgIdx ? refStore.get(ctx.message.refMsgIdx) : undefined);
        return Boolean(entry?.isBot);
      },
    })
  );

  // 5. Content sanitization
  bot.use(
    contentSanitizer({
      stripBotMention: true,
      parseFaceTags: true,
      transform: (content, ctx) =>
        normalizeQQMentions(content, ctx.message.mentions, ctx.bot.appId),
    })
  );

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

  const sendReply = (sessionId: string, replyTarget: ReplyTarget, rawReply: string) =>
    deliverQQReply({
      rawReply,
      stickers,
      replyTarget,
      replyLimiter,
      sendText: (target, chunk) => bot.sendText(target, chunk),
      sendImage: (target, filePath) => bot.sendImage(target, { localPath: filePath }),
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
      onImageResult: (info) => {
        logger.log({
          type: "outbound_image",
          label,
          sessionId,
          scope: replyTarget.scope,
          targetId: replyTarget.targetId,
          msgId: info.msgId,
          fallbackProactive: info.fallbackProactive,
          stickerName: info.stickerName,
          filePath: "",
          ok: info.ok,
          error: info.error,
          durationMs: info.durationMs,
        });
      },
    });

  const sendReplyTextOnly = (sessionId: string, replyTarget: ReplyTarget, content: string) =>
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

  const dispatchBatch = async (
    rawContent: string,
    imageUrls: string[],
    meta: PendingQQMeta,
    batchCount = 1,
    batchMessageIds?: readonly string[]
  ) => {
    const isCommand = QQ_PASSTHROUGH_COMMANDS.has(rawContent);
    const basePrompt = formatQQPrompt(rawContent, meta.isGroup, meta.senderName, {
      wasMentioned: meta.wasMentioned,
      isReplyToBot: meta.isReplyToBot,
    });
    const unread =
      meta.isGroup && !isCommand
        ? groupContext.consumeUnread(
            meta.sessionId,
            new Set(batchMessageIds ?? meta.messageIds)
          )
        : undefined;
    const unreadContext = unread?.context;
    const effectiveImageUrls = mergeQQImageUrls(unread?.imageUrls ?? [], imageUrls);
    const followupHint =
      meta.isGroup && !isCommand && meta.isFollowup
        ? "[系统提示：这条消息没有 @ 你，只是因为群里刚和你聊过才顺带转给你。如果是在接着跟你聊、起哄或补充信息，请简短自然地接一句；如果明显是群友之间互聊与你无关、或无需接话，请只回复 [SKIP]（注意：只有带本条提示的未 @ 消息才允许输出 [SKIP]）。]"
        : undefined;
    const prompt = [unreadContext, followupHint, basePrompt].filter(Boolean).join("\n\n");
    const scopeLabel = meta.isGroup
      ? `[${label} Group ${sanitizeQQSessionSegment(meta.replyTarget.targetId)}]`
      : `[${label} C2C]`;
    console.log(
      `${scopeLabel} ${meta.senderName}: ${rawContent}${
        effectiveImageUrls.length > 0 ? ` [${effectiveImageUrls.length} image(s)]` : ""
      }${unreadContext ? " [+group context]" : ""}${meta.isFollowup ? " [followup]" : ""}${
        batchCount > 1 ? ` [merged ${batchCount} msg(s)]` : ""
      }`
    );

    if (meta.isGroup && !isCommand && !meta.isFollowup) {
      conversationGate.activate(meta.sessionId, false);
    }

    const deliveryTarget: Extract<DeliveryTarget, { channel: "qq" }> = {
      channel: "qq",
      channelKey: label,
      isGroup: meta.isGroup,
      targetId: meta.replyTarget.targetId,
      systemPromptFile,
    };

    const actor = {
      channel: "qq" as const,
      isGroup: meta.isGroup,
      userId: meta.authorId,
      isOwner: ownerSet.has(meta.authorId),
      deliveryTarget,
    };
    const handleProgress = async (text: string) => {
      if (isQQSkipToken(text)) return;
      await sendReply(meta.sessionId, meta.replyTarget, text);
    };

    const downloadedImages: string[] = [];
    try {
      for (const url of effectiveImageUrls) {
        downloadedImages.push(await downloadQQImage(url));
      }
      const initialReply = await agent.ask(meta.sessionId, prompt, {
        systemPromptFile,
        images: downloadedImages.length > 0 ? downloadedImages : undefined,
        onProgress: handleProgress,
        actor,
      });
      const resolved = await resolveQQAgentReply({
        initialReply,
        isFollowup: Boolean(meta.isFollowup),
        retryExplicitSkip: async () => {
          console.warn(`${scopeLabel} unexpected [SKIP] on direct trigger, retrying once.`);
          return agent.ask(meta.sessionId, QQ_EXPLICIT_SKIP_RETRY_PROMPT, {
            systemPromptFile,
            onProgress: handleProgress,
            actor,
          });
        },
      });
      if (resolved.action === "skip_followup") {
        const closed = conversationGate.recordSkip(meta.sessionId);
        logger.log({
          type: "interject_decision",
          label,
          groupKey: meta.sessionId,
          action: "skip_model",
          reason: closed ? "model_skip_close" : "model_skip",
        });
        return;
      }
      if (resolved.action === "suppress_explicit_skip") {
        if (meta.isGroup) {
          logger.log({
            type: "interject_decision",
            label,
            groupKey: meta.sessionId,
            action: "skip_model",
            reason: "explicit_skip_suppressed",
          });
        }
        return;
      }
      if (meta.isGroup && !isCommand) {
        conversationGate.activate(meta.sessionId, Boolean(meta.isFollowup));
      }
      await sendReply(meta.sessionId, meta.replyTarget, resolved.reply);
      if (meta.isGroup && !isCommand) {
        conversationGate.touch(meta.sessionId);
        const cleanReply = stickers ? stickers.extract(resolved.reply).text : resolved.reply;
        if (cleanReply) {
          groupContext.recordBotReply(meta.sessionId, cleanReply);
        }
      }
    } catch (err) {
      console.error(`${scopeLabel} agent bridge error for ${meta.authorId}:`, err);
      try {
        await sendReplyTextOnly(
          meta.sessionId,
          meta.replyTarget,
          "抱歉，处理消息时出错了，请稍后再试。"
        );
      } catch (replyErr) {
        console.error(`${scopeLabel} failed to send error reply:`, replyErr);
      }
    } finally {
      for (const imgPath of downloadedImages) {
        try {
          rmSync(imgPath, { force: true });
        } catch {
          // ignore cleanup errors
        }
      }
    }
  };

  const batcher = new MessageBatcher<QQBatchItem<PendingQQMeta>>({
    debounceMs: options.debounceMs ?? 1500,
    onFlush: async (_key, items) => {
      const merged = mergeQQBatch(items);
      const batchMessageIds = items.flatMap((item) => item.meta.messageIds);
      const isFollowup = items.every((item) => item.meta.isFollowup === true);
      const wasMentioned = items.some((item) => item.meta.wasMentioned === true);
      const isReplyToBot = items.some((item) => item.meta.isReplyToBot === true);
      await dispatchBatch(
        merged.rawContent,
        merged.imageUrls,
        { ...merged.latest, isFollowup, wasMentioned, isReplyToBot },
        items.length,
        batchMessageIds
      );
    },
    onError: (key, err) => {
      console.error(`[${label}] batch flush error for ${key}:`, err);
    },
  });

  bot.on("message", async (ctx, msg: QQBotInboundMessage) => {
    const scope = msg.replyTarget.scope;
    if (scope !== "c2c" && scope !== "group") {
      return;
    }

    const quote = ctx.state.quote as ResolvedQuote | undefined;
    const mention = ctx.state.mention as MentionDecision | undefined;
    const refEntry =
      quote?.entry ?? (msg.refMsgIdx ? refStore.get(msg.refMsgIdx) : undefined);
    const parsed = extractQQInput({ msg, quote, refEntry });

    const isGroup = scope === "group";
    const sessionId = buildQQSessionId(scope, msg.replyTarget.targetId);
    const senderName = formatQQSenderName(msg.author);
    const replyTarget: ReplyTarget = {
      scope,
      targetId: msg.replyTarget.targetId,
      msgId: msg.replyTarget.msgId,
    };
    const msgTimestamp = Date.parse(msg.timestamp) || Date.now();

    let isFollowup = false;
    let alreadyRecorded = false;
    if (isGroup && mention && !mention.shouldAnswer) {
      groupContext.record(sessionId, {
        messageId: msg.messageId,
        senderId: msg.author.id,
        senderName,
        text: parsed.historySummary,
        imageUrls: parsed.imageUrls,
        timestamp: msgTimestamp,
      });
      alreadyRecorded = true;
      const decision = conversationGate.evaluateUnmentioned(sessionId, {
        senderId: msg.author.id,
        text: parsed.text,
        isMediaOnly: parsed.isMediaOnly,
        isReplyToOther: parsed.isReplyToOther,
        hasMentionOthers: parsed.hasMentionOthers,
        hasMentionEveryone: parsed.hasMentionEveryone,
        isCommand: QQ_ALL_COMMANDS.has(resolveQQRawContent(parsed)),
      });
      logger.log({
        type: "interject_decision",
        label,
        groupKey: sessionId,
        action: decision.action,
        reason: decision.reason,
      });
      if (decision.action === "skip" || decision.action === "pause") {
        logger.log({
          type: "inbound_ignored",
          label,
          rawEventType: msg.rawEventType,
          messageId: msg.messageId,
          reason: `buffered_group_context:${decision.reason}`,
          scope,
        });
        return;
      }
      isFollowup = decision.action === "trigger_followup";
    }

    const rawContent = resolveQQRawContent(parsed);
    if (rawContent === "/id") {
      console.log(`[${label} ${isGroup ? "Group" : "C2C"}] ${senderName}: /id`);
      const text = formatQQIdReply({
        channelKey: label,
        scope,
        targetId: replyTarget.targetId,
        authorId: msg.author.id,
        sessionId,
      });
      try {
        await sendReplyTextOnly(sessionId, replyTarget, text);
      } catch (err) {
        console.error(`[${label}] failed to reply /id:`, err);
      }
      return;
    }

    const meta: PendingQQMeta = {
      authorId: msg.author.id,
      senderName,
      isGroup,
      sessionId,
      replyTarget,
      messageIds: [msg.messageId],
      isFollowup,
      wasMentioned: Boolean(isGroup && mention?.wasMentioned),
      isReplyToBot: Boolean(isGroup && (parsed.isReplyToBot || mention?.implicit)),
    };

    const batchKey = `${sessionId}::${msg.author.id}`;
    if (QQ_PASSTHROUGH_COMMANDS.has(rawContent)) {
      batcher.cancel(batchKey);
      if (isGroup && (rawContent === "/new" || rawContent === "/reset")) {
        groupContext.reset(sessionId);
        conversationGate.reset(sessionId);
      }
      await dispatchBatch(rawContent, [], meta, 1, [msg.messageId]);
      return;
    }

    if (isGroup && !alreadyRecorded) {
      groupContext.record(sessionId, {
        messageId: msg.messageId,
        senderId: msg.author.id,
        senderName,
        text: parsed.historySummary,
        imageUrls: parsed.imageUrls,
        timestamp: msgTimestamp,
      });
    }

    // Defer pure images or bare @-mentions briefly so follow-up text merges in one turn.
    const shouldDefer = !parsed.text.trim();
    batcher.push(batchKey, { parsed, meta }, { defer: shouldDefer });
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
      await deliverQQReply({
        rawReply: content,
        stickers,
        replyTarget: { scope, targetId: target.targetId },
        sendText: (t, chunk) => bot.sendText(t, chunk),
        sendImage: (t, filePath) => bot.sendImage(t, { localPath: filePath }),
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
        onImageResult: (info) => {
          logger.log({
            type: "outbound_image",
            label,
            scope,
            targetId: target.targetId,
            stickerName: info.stickerName,
            filePath: "",
            ok: info.ok,
            error: info.error,
            durationMs: info.durationMs,
          });
        },
      });
    },
  };
}
