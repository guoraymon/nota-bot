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
import { computeTypingDelayMs, segmentChatReply } from "../reply-segment";
import type { DeliveryTarget } from "../scheduler/types";
import type { StickerLibrary } from "../stickers";
import { formatTimestampPrefix } from "../time";
import { GroupContextBuffer } from "./qq-group-context";
import { GroupTurnScheduler } from "./qq-group-scheduler";
import { GroupConversationGate } from "./qq-interjector";
import { createQQLogger } from "./qq-logger";
import {
  QQ_ALL_COMMANDS,
  QQ_PASSTHROUGH_COMMANDS,
  downloadQQImage,
  downloadQQVideo,
  extractQQInput,
  MAX_QQ_VIDEOS_PER_BATCH,
  mergeQQBatch,
  mergeQQImageUrls,
  normalizeQQMentions,
  resolveQQRawContent,
  type QQBatchItem,
  type QQMentionedUser,
} from "./qq-parser";
import { getMediaUserErrorMessage, ingestInboundMedia, type VideoCache } from "../media";

export { QQ_PASSTHROUGH_COMMANDS };

const DEFAULT_MAX_CHUNK_CHARS = 4500;
const DEFAULT_CHUNK_DELAY_MS = 350;
const GROUP_HOT_DELAY_MS = 2_500;
const GROUP_HOT_MAX_WAIT_MS = 8_000;
const GROUP_COLD_DELAY_MS = 8_000;
const GROUP_COLD_MAX_WAIT_MS = 25_000;

export interface QQChannelOptions {
  channel: ChannelConfig;
  label: string;
  agent: AgentBridge;
  systemPromptFile?: string;
  stickers?: StickerLibrary;
  videoCache?: VideoCache;
  ownerIds?: readonly string[];
  triggerNames?: readonly string[];
  debounceMs?: number;
  sessionDir?: string;
  onGroupAmbientMessage?: (entry: {
    sessionId: string;
    speakerId: string;
    speakerName: string;
    mentions?: readonly QQMentionedUser[];
    text: string;
    timestamp: number;
  }) => void;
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
  segment?: boolean;
  maxSegments?: number;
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

export function formatQQPrompt(
  content: string,
  isGroup: boolean,
  senderName: string,
  options?: {
    wasMentioned?: boolean;
    isReplyToBot?: boolean;
    isOwner?: boolean;
    now?: Date;
    timeZone?: string;
  }
): string {
  if (QQ_PASSTHROUGH_COMMANDS.has(content)) {
    return content;
  }
  const timePrefix = options?.now ? `${formatTimestampPrefix(options.now, options.timeZone)} ` : "";
  if (!isGroup) {
    return options?.isOwner ? `${timePrefix}[作者]: ${content}` : `${timePrefix}${content}`;
  }
  const ownerTag = options?.isOwner ? " [作者]" : "";
  if (options?.wasMentioned) {
    return `${timePrefix}[群成员 ${senderName} (@了你)]${ownerTag}: ${content}`;
  }
  if (options?.isReplyToBot) {
    return `${timePrefix}[群成员 ${senderName} (回复了你)]${ownerTag}: ${content}`;
  }
  return `${timePrefix}[群成员 ${senderName}]${ownerTag}: ${content}`;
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
  const parts = params.segment
    ? segmentChatReply(params.content, { maxSegments: params.maxSegments })
    : [params.content];
  const chunks = parts.flatMap((part) => splitMarkdownChunks(part, maxChars));
  if (chunks.length === 0) {
    return;
  }

  const proactiveTarget: ReplyTarget = {
    scope: params.replyTarget.scope,
    targetId: params.replyTarget.targetId,
  };

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    if (i > 0) {
      const delayMs =
        params.chunkDelayMs !== undefined
          ? params.chunkDelayMs
          : params.segment
            ? computeTypingDelayMs(chunk)
            : DEFAULT_CHUNK_DELAY_MS;
      if (delayMs > 0) {
        await Bun.sleep(delayMs);
      }
    }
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
  const isPassive = Boolean(params.replyTarget.msgId);
  const hasSticker = Boolean(extracted.stickerPath);

  if (extracted.text) {
    let maxSegments = hasSticker ? 3 : 4;
    if (isPassive && params.replyLimiter && params.replyTarget.msgId) {
      const remaining = params.replyLimiter.checkLimit(params.replyTarget.msgId).remaining;
      maxSegments = Math.max(1, Math.min(maxSegments, remaining - (hasSticker ? 1 : 0)));
    }
    await deliverQQText({
      content: extracted.text,
      replyTarget: params.replyTarget,
      sendText: params.sendText,
      replyLimiter: params.replyLimiter,
      maxChunkChars: params.maxChunkChars,
      chunkDelayMs: params.chunkDelayMs,
      segment: isPassive,
      maxSegments,
      onChunkResult: params.onChunkResult,
    });
  }

  if (extracted.stickerPath) {
    if (extracted.text) {
      const delayMs = params.stickerDelayMs ?? (isPassive ? computeTypingDelayMs("") : 0);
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

type QQTriggerKind = "direct" | "followup" | "ambient";

interface PendingQQMeta {
  authorId: string;
  senderName: string;
  isGroup: boolean;
  sessionId: string;
  replyTarget: ReplyTarget;
  messageIds: string[];
  triggerKind: QQTriggerKind;
  wasMentioned?: boolean;
  isReplyToBot?: boolean;
  mentions?: readonly QQMentionedUser[];
}

interface PendingGroupTurn {
  rawContent: string;
  imageUrls: string[];
  videoUrls: string[];
  meta: PendingQQMeta;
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
    videoUrls: string[],
    meta: PendingQQMeta,
    batchCount = 1,
    batchMessageIds?: readonly string[]
  ) => {
    const isCommand = QQ_PASSTHROUGH_COMMANDS.has(rawContent);
    const releaseBusy = meta.isGroup ? groupScheduler.markBusy(meta.sessionId) : undefined;
    const isOwner = ownerSet.has(meta.authorId);
    const basePrompt = formatQQPrompt(rawContent, meta.isGroup, meta.senderName, {
      wasMentioned: meta.wasMentioned,
      isReplyToBot: meta.isReplyToBot,
      isOwner,
      now: new Date(),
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
    const effectiveVideoUrls = videoUrls.slice(0, MAX_QQ_VIDEOS_PER_BATCH);
    const turnHint =
      meta.isGroup && !isCommand
        ? meta.triggerKind === "followup"
          ? "[系统提示：群里刚刚正在和你对话，群成员紧接着说了下面这些话（未再 @ 你）。请简短自然地顺着接一句，像群友聊天一样，不要长篇大论。]"
          : meta.triggerKind === "ambient"
            ? "[系统提示：你刚才旁听了群里这段公共闲聊（未 @ 你）。请像群里的熟悉搭档一样，自然、简短地冒泡接一句或回应大家的话题，不要生硬抢话或长篇大论。]"
            : undefined
        : undefined;
    const scopeLabel = meta.isGroup
      ? `[${label} Group ${sanitizeQQSessionSegment(meta.replyTarget.targetId)}]`
      : `[${label} C2C]`;
    const kindTag = meta.triggerKind === "direct" ? "" : ` [${meta.triggerKind}]`;
    console.log(
      `${scopeLabel} ${meta.senderName}: ${rawContent}${
        effectiveImageUrls.length > 0 ? ` [${effectiveImageUrls.length} image(s)]` : ""
      }${effectiveVideoUrls.length > 0 ? ` [${effectiveVideoUrls.length} video(s)]` : ""}${
        unreadContext ? " [+group context]" : ""
      }${kindTag}${batchCount > 1 ? ` [merged ${batchCount} msg(s)]` : ""}`
    );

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
      userName: meta.senderName,
      isOwner,
      deliveryTarget,
      mentions: meta.mentions && meta.mentions.length > 0 ? meta.mentions : undefined,
    };

    const subtaskNotices: string[] = [];
    let cleanupMedia: (() => void) | undefined;
    try {
      const media = await ingestInboundMedia({
        images: effectiveImageUrls,
        videos: effectiveVideoUrls,
        downloadImage: (url) => downloadQQImage(url),
        downloadVideo: (url) =>
          downloadQQVideo(url, {
            videoCache: options.videoCache,
            sessionId: meta.sessionId,
          }),
      });
      cleanupMedia = media.cleanup;
      const prompt = [unreadContext, ...media.contextBlocks, turnHint, basePrompt]
        .filter(Boolean)
        .join("\n\n");
      const reply = await agent.ask(meta.sessionId, prompt, {
        systemPromptFile,
        images: media.imagePaths.length > 0 ? media.imagePaths : undefined,
        onProgress: async (text) => {
          await sendReply(meta.sessionId, meta.replyTarget, text);
          if (meta.isGroup && !isCommand) {
            const cleanReply = stickers ? stickers.extract(text).text : text;
            if (cleanReply) {
              groupContext.recordBotReply(meta.sessionId, cleanReply);
            }
          }
        },
        onSubtaskNotice: (notice) => {
          const trimmed = notice.trim();
          if (trimmed) {
            subtaskNotices.push(trimmed);
          }
        },
        actor,
      });
      if (!reply.trim()) {
        console.log(`${scopeLabel} skipped reply (silent) for ${meta.senderName}`);
        return;
      }
      await sendReply(meta.sessionId, meta.replyTarget, reply);
      for (const notice of subtaskNotices) {
        await Bun.sleep(350);
        try {
          await sendReplyTextOnly(meta.sessionId, meta.replyTarget, notice);
        } catch (noticeErr) {
          console.error(`${scopeLabel} failed to send subtask notice:`, noticeErr);
        }
      }
      if (meta.isGroup && !isCommand) {
        if (meta.triggerKind === "ambient") {
          conversationGate.recordAmbient(meta.sessionId);
        } else {
          conversationGate.activate(meta.sessionId, meta.triggerKind === "followup");
        }
        const cleanReply = stickers ? stickers.extract(reply).text : reply;
        if (cleanReply) {
          groupContext.recordBotReply(meta.sessionId, cleanReply);
        }
      }
    } catch (err) {
      console.error(`${scopeLabel} agent bridge error for ${meta.authorId}:`, err);
      if (meta.triggerKind === "direct") {
        const fallbackText =
          getMediaUserErrorMessage(err) ?? "抱歉，处理消息时出错了，请稍后再试。";
        try {
          await sendReplyTextOnly(meta.sessionId, meta.replyTarget, fallbackText);
        } catch (replyErr) {
          console.error(`${scopeLabel} failed to send error reply:`, replyErr);
        }
      }
    } finally {
      cleanupMedia?.();
      releaseBusy?.();
    }
  };

  const groupScheduler = new GroupTurnScheduler<PendingGroupTurn>({
    onFire: async (_groupKey, turn, count) => {
      await dispatchBatch(
        turn.rawContent,
        turn.imageUrls,
        turn.videoUrls,
        turn.meta,
        count,
        turn.meta.messageIds
      );
    },
    onError: (groupKey, err) => {
      console.error(`[${label}] group scheduler error for ${groupKey}:`, err);
    },
  });

  const batcher = new MessageBatcher<QQBatchItem<PendingQQMeta>>({
    debounceMs: options.debounceMs ?? 1500,
    onFlush: async (_key, items) => {
      const merged = mergeQQBatch(items);
      const batchMessageIds = items.flatMap((item) => item.meta.messageIds);
      const wasMentioned = items.some((item) => item.meta.wasMentioned === true);
      const isReplyToBot = items.some((item) => item.meta.isReplyToBot === true);
      await dispatchBatch(
        merged.rawContent,
        merged.imageUrls,
        merged.videoUrls,
        {
          ...merged.latest,
          triggerKind: "direct",
          wasMentioned,
          isReplyToBot,
          mentions: merged.mentionedUsers.length > 0 ? merged.mentionedUsers : undefined,
        },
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
    const rawContent = resolveQQRawContent(parsed);
    const mentionedUsers = parsed.mentionedUsers.length > 0 ? parsed.mentionedUsers : undefined;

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
        isCommand: QQ_ALL_COMMANDS.has(rawContent),
      });
      if (decision.action === "pause") {
        groupScheduler.cancel(sessionId);
      }
      if (decision.action === "skip" || decision.action === "pause") {
        if (!QQ_ALL_COMMANDS.has(rawContent) && parsed.historySummary.trim()) {
          options.onGroupAmbientMessage?.({
            sessionId,
            speakerId: msg.author.id,
            speakerName: senderName,
            mentions: mentionedUsers,
            text: parsed.historySummary,
            timestamp: msgTimestamp,
          });
        }
        logger.log({
          type: "interject_decision",
          label,
          groupKey: sessionId,
          action: decision.action,
          reason: decision.reason,
        });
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
      if (decision.action === "trigger_followup" || decision.action === "trigger_ambient") {
        if (groupScheduler.isBusy(sessionId)) {
          if (!QQ_ALL_COMMANDS.has(rawContent) && parsed.historySummary.trim()) {
            options.onGroupAmbientMessage?.({
              sessionId,
              speakerId: msg.author.id,
              speakerName: senderName,
              mentions: mentionedUsers,
              text: parsed.historySummary,
              timestamp: msgTimestamp,
            });
          }
          logger.log({
            type: "interject_decision",
            label,
            groupKey: sessionId,
            action: "skip",
            reason: "bot_busy",
          });
          logger.log({
            type: "inbound_ignored",
            label,
            rawEventType: msg.rawEventType,
            messageId: msg.messageId,
            reason: "buffered_group_context:bot_busy",
            scope,
          });
          return;
        }
        logger.log({
          type: "interject_decision",
          label,
          groupKey: sessionId,
          action: decision.action,
          reason: decision.reason,
        });
        const triggerKind: QQTriggerKind =
          decision.action === "trigger_followup" ? "followup" : "ambient";
        const meta: PendingQQMeta = {
          authorId: msg.author.id,
          senderName,
          isGroup,
          sessionId,
          replyTarget,
          messageIds: [msg.messageId],
          triggerKind,
          wasMentioned: false,
          isReplyToBot: false,
          mentions: mentionedUsers,
        };
        const timing =
          triggerKind === "followup"
            ? { delayMs: GROUP_HOT_DELAY_MS, maxWaitMs: GROUP_HOT_MAX_WAIT_MS }
            : { delayMs: GROUP_COLD_DELAY_MS, maxWaitMs: GROUP_COLD_MAX_WAIT_MS };
        groupScheduler.schedule(
          sessionId,
          { rawContent, imageUrls: parsed.imageUrls, videoUrls: parsed.videoUrls, meta },
          timing
        );
        return;
      }
      // decision.action === "trigger_name" -> fast channel
      logger.log({
        type: "interject_decision",
        label,
        groupKey: sessionId,
        action: decision.action,
        reason: decision.reason,
      });
      groupScheduler.cancel(sessionId);
    } else if (isGroup) {
      groupScheduler.cancel(sessionId);
    }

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
      triggerKind: "direct",
      wasMentioned: Boolean(isGroup && mention?.wasMentioned),
      isReplyToBot: Boolean(isGroup && (parsed.isReplyToBot || mention?.implicit)),
      mentions: mentionedUsers,
    };

    const batchKey = `${sessionId}::${msg.author.id}`;
    if (QQ_PASSTHROUGH_COMMANDS.has(rawContent)) {
      batcher.cancel(batchKey);
      if (isGroup) {
        groupScheduler.cancel(sessionId);
        if (rawContent === "/new" || rawContent === "/reset") {
          groupContext.reset(sessionId);
          conversationGate.reset(sessionId);
        }
      }
      await dispatchBatch(rawContent, [], [], meta, 1, [msg.messageId]);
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
      groupScheduler.stop();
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
