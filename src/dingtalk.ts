import { DWClient, TOPIC_ROBOT, type DWClientDownStream } from "dingtalk-stream";
import type { AgentBridge } from "./agent-bridge";
import { splitMarkdownChunks } from "./delivery";
import { cleanupStaleMedia, createDingTalkOpenApiClient } from "./dingtalk-api";
import {
  extractTitle,
  hasMarkdown,
  normalizeDingTalkMarkdown,
  splitWebhookMessages,
} from "./dingtalk-format";
import { createDingTalkLogger, sanitizeInboundPayload, type DingTalkLogger } from "./dingtalk-logger";
import {
  extractDingTalkInput,
  mergeDingTalkBatch,
  PASSTHROUGH_COMMANDS,
  resolveDingTalkRawContent,
  type DingTalkBatchItem,
  type DingTalkRobotMessage,
} from "./dingtalk-parser";
import { getMediaUserErrorMessage, ingestInboundMedia, type VideoCache } from "./media";
import { MessageBatcher } from "./message-batcher";
import { computeTypingDelayMs } from "./reply-segment";
import type { DeliveryTarget } from "./scheduler/types";
import type { StickerLibrary } from "./stickers";
import { formatTimestampPrefix } from "./time";

export {
  extractDingTalkInput,
  mergeDingTalkBatch,
  resolveDingTalkRawContent,
  splitWebhookMessages,
  type DingTalkRobotMessage,
};

export function formatDingTalkPrompt(
  rawContent: string,
  options: {
    isGroup: boolean;
    senderName: string;
    groupName?: string;
    isOwner?: boolean;
    now?: Date;
    timeZone?: string;
  }
): string {
  if (PASSTHROUGH_COMMANDS.has(rawContent)) {
    return rawContent;
  }
  const timePrefix = options.now ? `${formatTimestampPrefix(options.now, options.timeZone)} ` : "";
  const ownerTag = options.isOwner ? " [作者]" : "";
  if (!options.isGroup) {
    return options.isOwner ? `${timePrefix}[作者]: ${rawContent}` : `${timePrefix}${rawContent}`;
  }
  const groupName = options.groupName?.trim();
  return groupName
    ? `${timePrefix}[群聊 ${groupName}] [群成员 ${options.senderName}]${ownerTag}: ${rawContent}`
    : `${timePrefix}[群成员 ${options.senderName}]${ownerTag}: ${rawContent}`;
}

export interface DingTalkBotOptions {
  clientId: string;
  clientSecret: string;
  channelKey?: string;
  agent: AgentBridge;
  systemPromptFile?: string;
  stickers?: StickerLibrary;
  videoCache?: VideoCache;
  ownerIds?: readonly string[];
  debounceMs?: number;
}

export interface DeliverDingTalkReplyParams {
  rawReply: string;
  stickers?: StickerLibrary;
  deliveryTarget?: Extract<DeliveryTarget, { channel: "dingtalk" }>;
  sendWebhook: (text: string) => Promise<void>;
  sendSticker: (stickerPath: string, stickerName?: string) => Promise<void>;
  sendProactive?: (
    target: Extract<DeliveryTarget, { channel: "dingtalk" }>,
    content: string
  ) => Promise<void>;
  logScope?: string;
  stickerDelayMs?: number;
}

export async function deliverDingTalkReply(params: DeliverDingTalkReplyParams): Promise<void> {
  const extracted = params.stickers ? params.stickers.extract(params.rawReply) : { text: params.rawReply };
  if (extracted.text) {
    try {
      await params.sendWebhook(extracted.text);
    } catch (webhookErr) {
      if (params.deliveryTarget && params.sendProactive) {
        console.warn(
          `${params.logScope ?? "[DingTalk]"} webhook reply failed, falling back to proactive send:`,
          webhookErr
        );
        await params.sendProactive(params.deliveryTarget, params.rawReply);
        return;
      }
      throw webhookErr;
    }
  }
  if (extracted.stickerPath) {
    if (extracted.text) {
      const delayMs = params.stickerDelayMs ?? computeTypingDelayMs("");
      if (delayMs > 0) {
        await Bun.sleep(delayMs);
      }
    }
    await params.sendSticker(extracted.stickerPath, extracted.stickerName);
  }
}

interface OutboundLogMeta {
  logger: DingTalkLogger;
  sessionId: string;
  conversationId?: string;
  isGroup: boolean;
}

async function replyViaWebhook(
  sessionWebhook: string,
  content: string,
  atUserId: string | undefined,
  logMeta: OutboundLogMeta
): Promise<void> {
  const bubbles = splitWebhookMessages(content);
  for (let i = 0; i < bubbles.length; i++) {
    const bubble = bubbles[i]!;
    if (i > 0) {
      await Bun.sleep(computeTypingDelayMs(bubble));
    }
    // Only @-mention on the first bubble in group chat to avoid repeated pings.
    const at = i === 0 && atUserId ? { atUserIds: [atUserId] } : undefined;
    const payload = hasMarkdown(bubble)
      ? {
          msgtype: "markdown",
          markdown: {
            title: extractTitle(bubble),
            text: normalizeDingTalkMarkdown(bubble),
          },
          ...(at ? { at } : {}),
        }
      : {
          msgtype: "text",
          text: { content: bubble },
          ...(at ? { at } : {}),
        };

    const startedAt = Date.now();
    try {
      const res = await fetch(sessionWebhook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const responseBody = await res.text();
      logMeta.logger.log({
        type: "outbound_webhook",
        sessionId: logMeta.sessionId,
        conversationId: logMeta.conversationId,
        isGroup: logMeta.isGroup,
        bubbleIndex: i,
        bubbleCount: bubbles.length,
        payload,
        ok: res.ok,
        status: res.status,
        responseBody,
        durationMs: Date.now() - startedAt,
      });

      if (!res.ok) {
        throw new Error(`DingTalk webhook failed (${res.status}): ${responseBody}`);
      }
    } catch (err) {
      if (!(err instanceof Error && err.message.startsWith("DingTalk webhook failed ("))) {
        logMeta.logger.log({
          type: "outbound_webhook",
          sessionId: logMeta.sessionId,
          conversationId: logMeta.conversationId,
          isGroup: logMeta.isGroup,
          bubbleIndex: i,
          bubbleCount: bubbles.length,
          payload,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          durationMs: Date.now() - startedAt,
        });
      }
      throw err;
    }
  }
}

export interface DingTalkBotHandle {
  stop: () => void;
  sendProactive: (target: Extract<DeliveryTarget, { channel: "dingtalk" }>, content: string) => Promise<void>;
}

export async function startDingTalkBot(options: DingTalkBotOptions): Promise<DingTalkBotHandle> {
  const cleanedMedia = cleanupStaleMedia();
  if (cleanedMedia > 0) {
    console.log(`[DingTalk] cleaned ${cleanedMedia} stale temp media file(s).`);
  }

  const ownerSet = new Set((options.ownerIds ?? []).map((id) => id.trim()).filter(Boolean));
  const logger = createDingTalkLogger();
  const client = new DWClient({
    clientId: options.clientId,
    clientSecret: options.clientSecret,
  });

  const { downloadImage, downloadVideo, sendImage, sendMessage } = createDingTalkOpenApiClient(
    options.clientId,
    options.clientSecret
  );

  const sendProactive = async (
    target: Extract<DeliveryTarget, { channel: "dingtalk" }>,
    content: string
  ): Promise<void> => {
    const robotCode = target.robotCode || options.clientId;
    if (target.isGroup && !target.conversationId) {
      throw new Error("DingTalk group proactive message requires conversationId");
    }
    if (!target.isGroup && !target.userId) {
      throw new Error("DingTalk c2c proactive message requires userId (senderStaffId)");
    }

    const extracted = options.stickers ? options.stickers.extract(content) : { text: content };
    const chunks = extracted.text ? splitMarkdownChunks(extracted.text, 3500) : [];
    for (let i = 0; i < chunks.length; i++) {
      if (i > 0) {
        await Bun.sleep(350);
      }
      const chunk = chunks[i]!;
      const startedAt = Date.now();
      try {
        await sendMessage({
          robotCode,
          isGroup: target.isGroup,
          conversationId: target.conversationId,
          userId: target.userId,
          content: chunk,
        });
        logger.log({
          type: "outbound_proactive",
          conversationId: target.conversationId,
          isGroup: target.isGroup,
          chunkIndex: i,
          chunkCount: chunks.length,
          ok: true,
          durationMs: Date.now() - startedAt,
        });
      } catch (err) {
        logger.log({
          type: "outbound_proactive",
          conversationId: target.conversationId,
          isGroup: target.isGroup,
          chunkIndex: i,
          chunkCount: chunks.length,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          durationMs: Date.now() - startedAt,
        });
        throw err;
      }
    }

    if (extracted.stickerPath && (target.conversationId || target.userId)) {
      if (chunks.length > 0) {
        await Bun.sleep(350);
      }
      await sendImage({
        robotCode,
        isGroup: target.isGroup,
        userId: target.userId ?? "",
        conversationId: target.conversationId,
        filePath: extracted.stickerPath,
      });
    }
  };

  interface PendingDingTalkMeta {
    data: DingTalkRobotMessage;
    webhook: string;
    userId: string;
    senderName: string;
    isGroup: boolean;
    groupName?: string;
    isOwner: boolean;
    robotCode: string;
    sessionId: string;
    atUserId?: string;
    logMeta: OutboundLogMeta;
    logScope: string;
    deliveryTarget?: Extract<DeliveryTarget, { channel: "dingtalk" }>;
  }

  const createSendReply = (meta: PendingDingTalkMeta) => async (rawReply: string) => {
    await deliverDingTalkReply({
      rawReply,
      stickers: options.stickers,
      deliveryTarget: meta.deliveryTarget,
      logScope: meta.logScope,
      sendWebhook: (text) => replyViaWebhook(meta.webhook, text, meta.atUserId, meta.logMeta),
      sendProactive,
      sendSticker: async (filePath, stickerName) => {
        const imgStartedAt = Date.now();
        try {
          await sendImage({
            robotCode: meta.robotCode,
            isGroup: meta.isGroup,
            userId: meta.userId,
            conversationId: meta.data.conversationId,
            filePath,
          });
          logger.log({
            type: "outbound_image",
            sessionId: meta.sessionId,
            conversationId: meta.data.conversationId,
            isGroup: meta.isGroup,
            stickerName,
            filePath,
            ok: true,
            durationMs: Date.now() - imgStartedAt,
          });
        } catch (imgErr) {
          logger.log({
            type: "outbound_image",
            sessionId: meta.sessionId,
            conversationId: meta.data.conversationId,
            isGroup: meta.isGroup,
            stickerName,
            filePath,
            ok: false,
            error: imgErr instanceof Error ? imgErr.message : String(imgErr),
            durationMs: Date.now() - imgStartedAt,
          });
          console.error(`${meta.logScope} failed to send sticker (${stickerName}):`, imgErr);
        }
      },
    });
  };

  const dispatchBatch = async (
    rawContent: string,
    downloadCodes: string[],
    videoDownloadCodes: string[],
    meta: PendingDingTalkMeta,
    batchCount = 1
  ) => {
    const basePrompt = formatDingTalkPrompt(rawContent, {
      isGroup: meta.isGroup,
      senderName: meta.senderName,
      groupName: meta.groupName,
      isOwner: meta.isOwner,
      now: new Date(),
    });
    console.log(
      `${meta.logScope} ${meta.senderName}: ${rawContent}${
        downloadCodes.length > 0 ? ` [${downloadCodes.length} image(s)]` : ""
      }${videoDownloadCodes.length > 0 ? ` [${videoDownloadCodes.length} video(s)]` : ""}${
        batchCount > 1 ? ` [merged ${batchCount} msg(s)]` : ""
      }`
    );

    const sendReply = createSendReply(meta);
    const subtaskNotices: string[] = [];
    let cleanupMedia: (() => void) | undefined;
    try {
      const media = await ingestInboundMedia({
        images: downloadCodes,
        videos: videoDownloadCodes,
        downloadImage: (code) => downloadImage(code, meta.robotCode),
        downloadVideo: (code) =>
          downloadVideo(code, meta.robotCode, {
            videoCache: options.videoCache,
            sessionId: meta.sessionId,
          }),
      });
      cleanupMedia = media.cleanup;
      const prompt = [...media.contextBlocks, basePrompt].filter(Boolean).join("\n\n");
      const reply = await options.agent.ask(meta.sessionId, prompt, {
        systemPromptFile: options.systemPromptFile,
        onProgress: sendReply,
        onSubtaskNotice: (notice) => {
          const trimmed = notice.trim();
          if (trimmed) {
            subtaskNotices.push(trimmed);
          }
        },
        images: media.imagePaths.length > 0 ? media.imagePaths : undefined,
        actor: {
          channel: "dingtalk",
          isGroup: meta.isGroup,
          groupName: meta.groupName,
          userId: meta.userId,
          userName: meta.senderName,
          isOwner: meta.isOwner,
          deliveryTarget: meta.deliveryTarget,
        },
      });
      if (!reply.trim()) {
        console.log(`${meta.logScope} skipped reply (silent) for ${meta.senderName}`);
        return;
      }
      await sendReply(reply);
      for (const notice of subtaskNotices) {
        await Bun.sleep(350);
        try {
          await replyViaWebhook(meta.webhook, notice, undefined, meta.logMeta);
        } catch (noticeErr) {
          console.error(`${meta.logScope} failed to send subtask notice:`, noticeErr);
        }
      }
    } catch (err) {
      console.error(`${meta.logScope} agent bridge error for ${meta.userId}:`, err);
      const fallbackText =
        getMediaUserErrorMessage(err) ?? "抱歉，处理消息时出错了，请稍后再试。";
      try {
        await replyViaWebhook(meta.webhook, fallbackText, meta.atUserId, meta.logMeta);
      } catch (replyErr) {
        console.error(`${meta.logScope} failed to send error reply:`, replyErr);
      }
    } finally {
      cleanupMedia?.();
    }
  };

  const batcher = new MessageBatcher<DingTalkBatchItem<PendingDingTalkMeta>>({
    debounceMs: options.debounceMs ?? 1500,
    onFlush: async (_key, items) => {
      const merged = mergeDingTalkBatch(items);
      await dispatchBatch(
        merged.rawContent,
        merged.downloadCodes,
        merged.videoDownloadCodes,
        merged.latest,
        items.length
      );
    },
    onError: (key, err) => {
      console.error(`[DingTalk] batch flush error for ${key}:`, err);
    },
  });

  client.registerCallbackListener(TOPIC_ROBOT, async (res: DWClientDownStream) => {
    // Ack immediately so DingTalk does not retry while pi is processing.
    client.socketCallBackResponse(res.headers.messageId, {});

    let data: DingTalkRobotMessage;
    try {
      data = JSON.parse(res.data) as DingTalkRobotMessage;
    } catch (err) {
      logger.log({
        type: "inbound_parse_error",
        messageId: res.headers.messageId,
        rawText: res.data,
        error: err instanceof Error ? err.message : String(err),
      });
      console.error("[DingTalk] failed to parse event data:", err);
      return;
    }

    logger.log({
      type: "inbound",
      messageId: res.headers.messageId,
      raw: sanitizeInboundPayload(data),
    });

    // Handle both 1:1 private messages ("1") and group @-mentions ("2").
    const isGroup = data.conversationType === "2";
    if (data.conversationType !== "1" && !isGroup) {
      logger.log({
        type: "inbound_ignored",
        messageId: res.headers.messageId,
        reason: "unsupported_conversation_type",
        conversationType: data.conversationType,
        msgtype: data.msgtype,
      });
      return;
    }

    const parsed = extractDingTalkInput(data);
    const webhook = data.sessionWebhook;
    const userId = data.senderStaffId ?? data.senderId;

    if (!parsed || !webhook || !userId) {
      logger.log({
        type: "inbound_ignored",
        messageId: res.headers.messageId,
        reason: !parsed ? "unparsed_input" : !webhook ? "missing_webhook" : "missing_user_id",
        conversationType: data.conversationType,
        msgtype: data.msgtype,
      });
      return;
    }
    if (isGroup && !data.conversationId) {
      logger.log({
        type: "inbound_ignored",
        messageId: res.headers.messageId,
        reason: "missing_conversation_id",
        conversationType: data.conversationType,
        msgtype: data.msgtype,
      });
      return;
    }

    const robotCode = data.robotCode ?? options.clientId;
    const rawContent = resolveDingTalkRawContent(parsed);
    const senderName = data.senderNick ?? userId;
    const safeGroupId = data.conversationId
      ?.replace(/[^a-zA-Z0-9_-]/g, "_")
      .replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, "");
    const sessionId = isGroup ? `dingtalk-group-${safeGroupId || "default"}` : `dingtalk-c2c-${userId}`;
    const isCommand = PASSTHROUGH_COMMANDS.has(rawContent);
    const atUserId = isGroup ? data.senderStaffId : undefined;
    const logMeta: OutboundLogMeta = {
      logger,
      sessionId,
      conversationId: data.conversationId,
      isGroup,
    };
    const groupName = isGroup ? data.conversationTitle?.trim() || undefined : undefined;
    const logScope = isGroup
      ? `[DingTalk Group ${groupName ?? safeGroupId}]`
      : "[DingTalk C2C]";

    if (rawContent === "/id") {
      console.log(`${logScope} ${senderName}: ${rawContent}`);
      const lines = isGroup
        ? [
            "当前钉钉群聊投递标识：",
            ...(groupName ? [`- conversationTitle: \`${groupName}\``] : []),
            `- channelKey: \`${options.channelKey ?? options.clientId}\``,
            `- conversationId: \`${data.conversationId}\``,
            `- robotCode: \`${robotCode}\``,
            `- sessionId: \`${sessionId}\``,
          ]
        : [
            "当前钉钉私聊投递标识：",
            `- channelKey: \`${options.channelKey ?? options.clientId}\``,
            `- senderStaffId: \`${data.senderStaffId ?? "(缺失，无法用于单聊主动推送)"}\``,
            `- senderId: \`${data.senderId ?? ""}\``,
            `- robotCode: \`${robotCode}\``,
            `- sessionId: \`${sessionId}\``,
          ];
      try {
        await replyViaWebhook(webhook, lines.join("\n"), atUserId, logMeta);
      } catch (err) {
        console.error(`${logScope} failed to reply /id:`, err);
      }
      return;
    }

    const deliveryTarget: Extract<DeliveryTarget, { channel: "dingtalk" }> | undefined = isGroup
      ? {
          channel: "dingtalk",
          channelKey: options.channelKey,
          isGroup: true,
          robotCode,
          conversationId: data.conversationId,
          systemPromptFile: options.systemPromptFile,
        }
      : data.senderStaffId
        ? {
            channel: "dingtalk",
            channelKey: options.channelKey,
            isGroup: false,
            robotCode,
            userId: data.senderStaffId,
            systemPromptFile: options.systemPromptFile,
          }
        : undefined;

    const meta: PendingDingTalkMeta = {
      data,
      webhook,
      userId,
      senderName,
      isGroup,
      groupName,
      isOwner: Boolean(
        (data.senderStaffId && ownerSet.has(data.senderStaffId)) ||
          (data.senderId && ownerSet.has(data.senderId))
      ),
      robotCode,
      sessionId,
      atUserId,
      logMeta,
      logScope,
      deliveryTarget,
    };

    const batchKey = `${sessionId}::${userId}`;
    if (isCommand) {
      batcher.cancel(batchKey);
      await dispatchBatch(rawContent, [], [], meta, 1);
      return;
    }

    const shouldDefer = !parsed.text.trim();
    batcher.push(batchKey, { parsed, meta }, { defer: shouldDefer });
  });

  await client.connect();
  console.log("DingTalk Bot started (Stream C2C & Group -> agent bridge).");

  return {
    stop: () => {
      batcher.stop();
      client.disconnect();
    },
    sendProactive,
  };
}
