import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DWClient, TOPIC_ROBOT, type DWClientDownStream } from "dingtalk-stream";
import type { AgentBridge } from "./agent-bridge";
import { splitMarkdownChunks } from "./delivery";
import { createDingTalkLogger, sanitizeInboundPayload, type DingTalkLogger } from "./dingtalk-logger";
import type { DeliveryTarget } from "./scheduler/types";
import type { StickerLibrary } from "./stickers";

export interface DingTalkBotOptions {
  clientId: string;
  clientSecret: string;
  channelKey?: string;
  agent: AgentBridge;
  systemPromptFile?: string;
  stickers?: StickerLibrary;
  ownerIds?: readonly string[];
}

interface DingTalkRichTextItem {
  text?: string;
  downloadCode?: string;
  type?: string;
}

interface DingTalkCardNode {
  elementType?: string;
  value?: string;
  text?: string;
  downloadCode?: string;
  children?: DingTalkCardNode[];
  elements?: DingTalkCardNode[];
}

interface DingTalkRepliedMsg {
  msgType?: string;
  msgId?: string;
  senderId?: string;
  senderNick?: string;
  content?: {
    text?: string;
    content?: string;
    title?: string;
    markdown?: string | { title?: string; text?: string };
    downloadCode?: string;
    richText?: DingTalkRichTextItem[];
    cardContent?: DingTalkCardNode[];
  };
}

export interface DingTalkRobotMessage {
  conversationType?: string;
  conversationId?: string;
  conversationTitle?: string;
  isInAtList?: boolean;
  msgtype?: string;
  robotCode?: string;
  senderId?: string;
  senderStaffId?: string;
  senderNick?: string;
  sessionWebhook?: string;
  text?: {
    content?: string;
    isReplyMsg?: boolean;
    repliedMsg?: DingTalkRepliedMsg;
  };
  content?: {
    downloadCode?: string;
    richText?: DingTalkRichTextItem[];
  };
}

const MEDIA_DIR = join(tmpdir(), "nota-bot-media");

function extFromContentType(contentType: string | null): string {
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("jpeg") || ct.includes("jpg")) return ".jpg";
  if (ct.includes("webp")) return ".webp";
  if (ct.includes("gif")) return ".gif";
  return ".png";
}

function createDingTalkOpenApiClient(clientId: string, clientSecret: string) {
  let cachedToken: { token: string; expiresAt: number } | undefined;
  const mediaIdCache = new Map<string, { mediaId: string; expiresAt: number }>();

  async function getAccessToken(): Promise<string> {
    if (cachedToken && Date.now() < cachedToken.expiresAt) {
      return cachedToken.token;
    }
    const res = await fetch("https://api.dingtalk.com/v1.0/oauth2/accessToken", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ appKey: clientId, appSecret: clientSecret }),
    });
    if (!res.ok) {
      throw new Error(`DingTalk accessToken failed (${res.status}): ${await res.text()}`);
    }
    const json = (await res.json()) as { accessToken?: string; expireIn?: number };
    if (!json.accessToken) {
      throw new Error("DingTalk accessToken response missing accessToken");
    }
    const expireInMs = Math.max(60, (json.expireIn ?? 7200) - 60) * 1000;
    cachedToken = { token: json.accessToken, expiresAt: Date.now() + expireInMs };
    return json.accessToken;
  }

  async function downloadImage(downloadCode: string, robotCode: string): Promise<string> {
    const accessToken = await getAccessToken();
    const metaRes = await fetch("https://api.dingtalk.com/v1.0/robot/messageFiles/download", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-acs-dingtalk-access-token": accessToken,
      },
      body: JSON.stringify({ downloadCode, robotCode }),
    });
    if (!metaRes.ok) {
      throw new Error(`DingTalk file download meta failed (${metaRes.status}): ${await metaRes.text()}`);
    }
    const meta = (await metaRes.json()) as { downloadUrl?: string };
    if (!meta.downloadUrl) {
      throw new Error("DingTalk file download response missing downloadUrl");
    }

    const fileRes = await fetch(meta.downloadUrl);
    if (!fileRes.ok) {
      throw new Error(`DingTalk image fetch failed (${fileRes.status})`);
    }
    const ext = extFromContentType(fileRes.headers.get("content-type"));
    mkdirSync(MEDIA_DIR, { recursive: true });
    const filePath = join(MEDIA_DIR, `${randomUUID()}${ext}`);
    await Bun.write(filePath, await fileRes.arrayBuffer());
    return filePath;
  }

  async function uploadImage(filePath: string): Promise<string> {
    const cached = mediaIdCache.get(filePath);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.mediaId;
    }

    const accessToken = await getAccessToken();
    const form = new FormData();
    form.append("media", Bun.file(filePath));
    const res = await fetch(
      `https://oapi.dingtalk.com/media/upload?access_token=${encodeURIComponent(accessToken)}&type=image`,
      { method: "POST", body: form }
    );
    if (!res.ok) {
      throw new Error(`DingTalk media upload failed (${res.status}): ${await res.text()}`);
    }
    const json = (await res.json()) as { errcode?: number; errmsg?: string; media_id?: string };
    if (json.errcode && json.errcode !== 0) {
      throw new Error(`DingTalk media upload error (${json.errcode}): ${json.errmsg ?? "unknown"}`);
    }
    if (!json.media_id) {
      throw new Error("DingTalk media upload response missing media_id");
    }

    // DingTalk media_id is valid for 3 days; cache for 2 days.
    mediaIdCache.set(filePath, {
      mediaId: json.media_id,
      expiresAt: Date.now() + 48 * 60 * 60 * 1000,
    });
    return json.media_id;
  }

  async function sendImage(target: {
    robotCode: string;
    isGroup: boolean;
    userId: string;
    conversationId?: string;
    filePath: string;
  }): Promise<void> {
    const accessToken = await getAccessToken();
    const mediaId = await uploadImage(target.filePath);
    const msgParam = JSON.stringify({ photoURL: mediaId });

    const endpoint = target.isGroup
      ? "https://api.dingtalk.com/v1.0/robot/groupMessages/send"
      : "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend";
    const body = target.isGroup
      ? {
          robotCode: target.robotCode,
          openConversationId: target.conversationId,
          msgKey: "sampleImageMsg",
          msgParam,
        }
      : {
          robotCode: target.robotCode,
          userIds: [target.userId],
          msgKey: "sampleImageMsg",
          msgParam,
        };

    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-acs-dingtalk-access-token": accessToken,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`DingTalk sendImage failed (${res.status}): ${await res.text()}`);
    }
  }

  async function sendMessage(target: {
    robotCode: string;
    isGroup: boolean;
    userId?: string;
    conversationId?: string;
    content: string;
  }): Promise<void> {
    const accessToken = await getAccessToken();
    const useMarkdown = hasMarkdown(target.content);
    const msgKey = useMarkdown ? "sampleMarkdown" : "sampleText";
    const msgParam = useMarkdown
      ? JSON.stringify({
          title: extractTitle(target.content),
          text: normalizeDingTalkMarkdown(target.content),
        })
      : JSON.stringify({
          content: target.content,
        });

    const endpoint = target.isGroup
      ? "https://api.dingtalk.com/v1.0/robot/groupMessages/send"
      : "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend";
    const body = target.isGroup
      ? {
          robotCode: target.robotCode,
          openConversationId: target.conversationId,
          msgKey,
          msgParam,
        }
      : {
          robotCode: target.robotCode,
          userIds: [target.userId],
          msgKey,
          msgParam,
        };

    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-acs-dingtalk-access-token": accessToken,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`DingTalk sendMessage failed (${res.status}): ${await res.text()}`);
    }
  }

  return { downloadImage, sendImage, sendMessage };
}

function extractRichText(items: DingTalkRichTextItem[]): { texts: string[]; downloadCodes: string[] } {
  const texts: string[] = [];
  const downloadCodes: string[] = [];
  for (const item of items) {
    if (item.text?.trim()) {
      texts.push(item.text.trim());
    }
    if (item.downloadCode) {
      downloadCodes.push(item.downloadCode);
    }
  }
  return { texts, downloadCodes };
}

function extractCardContent(nodes: DingTalkCardNode[]): { text: string; downloadCodes: string[] } {
  const tokens: string[] = [];
  const downloadCodes: string[] = [];

  const visit = (list: DingTalkCardNode[]) => {
    for (const node of list) {
      if (node.downloadCode) {
        downloadCodes.push(node.downloadCode);
      }
      const text = node.value?.trim() || node.text?.trim();
      if (text) {
        tokens.push(text);
      }
      if (Array.isArray(node.children)) {
        visit(node.children);
      }
      if (Array.isArray(node.elements)) {
        visit(node.elements);
      }
    }
  };
  visit(nodes);

  const lines: string[] = [];
  let pendingBullet: string | undefined;
  for (const token of tokens) {
    if (/^[•·\-*]$/.test(token)) {
      pendingBullet = token;
      continue;
    }
    if (pendingBullet) {
      lines.push(`${pendingBullet} ${token}`);
      pendingBullet = undefined;
    } else {
      lines.push(token);
    }
  }
  if (pendingBullet) {
    lines.push(pendingBullet);
  }
  return { text: lines.join("\n"), downloadCodes };
}

function extractRepliedMessage(replied: DingTalkRepliedMsg): { quoteBlock: string; downloadCodes: string[] } | undefined {
  let quoteText = "";
  const downloadCodes: string[] = [];

  if (replied.msgType === "picture") {
    if (replied.content?.downloadCode) {
      downloadCodes.push(replied.content.downloadCode);
    }
  } else if (replied.msgType === "richText" && Array.isArray(replied.content?.richText)) {
    const rich = extractRichText(replied.content.richText);
    quoteText = rich.texts.join("\n");
    downloadCodes.push(...rich.downloadCodes);
  } else if (Array.isArray(replied.content?.cardContent)) {
    const card = extractCardContent(replied.content.cardContent);
    quoteText = card.text;
    downloadCodes.push(...card.downloadCodes);
  } else {
    const content = replied.content;
    const md = content?.markdown;
    const mdText = typeof md === "string" ? md : md?.text;
    const mdTitle = typeof md === "object" ? md?.title : undefined;
    const body = content?.text?.trim() || content?.content?.trim() || mdText?.trim() || "";
    const title = content?.title?.trim() || mdTitle?.trim() || "";
    quoteText = title && body && !body.includes(title) ? `${title}\n${body}` : body || title;
    if (content?.downloadCode) {
      downloadCodes.push(content.downloadCode);
    }
  }

  if (!quoteText && downloadCodes.length === 0) {
    return undefined;
  }

  const label = replied.senderNick ? `引用 ${replied.senderNick} 的消息` : "引用消息";
  const bodyLines = quoteText
    ? quoteText.split(/\r?\n/).map((line) => `> ${line}`)
    : ["> [图片]"];
  const quoteBlock = `[${label}]\n${bodyLines.join("\n")}`;
  return { quoteBlock, downloadCodes };
}

const PASSTHROUGH_COMMANDS = new Set(["/reset", "/new", "/cancel", "/stop", "/id"]);
const DEFAULT_IMAGE_ONLY_PROMPT = "请查看这张图片并回复我。";
const DEFAULT_BARE_MENTION_PROMPT = "（仅 @ 了你，没有附带文字内容）";

export function resolveDingTalkRawContent(parsed: { text: string; downloadCodes: string[] }): string {
  if (parsed.text) return parsed.text;
  return parsed.downloadCodes.length > 0 ? DEFAULT_IMAGE_ONLY_PROMPT : DEFAULT_BARE_MENTION_PROMPT;
}

function isGroupMention(data: DingTalkRobotMessage): boolean {
  return data.conversationType === "2" && data.isInAtList !== false;
}

export function extractDingTalkInput(data: DingTalkRobotMessage): { text: string; downloadCodes: string[] } | undefined {
  if (data.msgtype === "text") {
    const text = data.text?.content?.trim() ?? "";
    if (PASSTHROUGH_COMMANDS.has(text)) {
      return { text, downloadCodes: [] };
    }
    if (data.text?.isReplyMsg && data.text.repliedMsg) {
      const replied = extractRepliedMessage(data.text.repliedMsg);
      if (replied) {
        return {
          text: text ? `${replied.quoteBlock}\n\n${text}` : replied.quoteBlock,
          downloadCodes: replied.downloadCodes,
        };
      }
    }
    if (!text) {
      return isGroupMention(data) ? { text: "", downloadCodes: [] } : undefined;
    }
    return { text, downloadCodes: [] };
  }
  if (data.msgtype === "picture") {
    const code = data.content?.downloadCode;
    return code ? { text: "", downloadCodes: [code] } : undefined;
  }
  if (data.msgtype === "richText" && Array.isArray(data.content?.richText)) {
    const { texts, downloadCodes } = extractRichText(data.content.richText);
    if (texts.length === 0 && downloadCodes.length === 0) {
      return isGroupMention(data) ? { text: "", downloadCodes: [] } : undefined;
    }
    return { text: texts.join("\n"), downloadCodes };
  }
  return undefined;
}

function hasMarkdown(text: string): boolean {
  return /(^|\n)\s*(#{1,6}\s|[-*+]\s|\d+\.\s|```|>)|\*\*[^*]+\*\*|`[^`]+`/.test(text);
}

function extractTitle(text: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.replace(/^[#>*\-\s`]+/, "").replace(/[*`]/g, "").trim())
    .find((line) => line.length > 0);
  return (firstLine ?? "消息回复").slice(0, 32);
}

function normalizeDingTalkMarkdown(text: string): string {
  // DingTalk collapses single newlines outside fenced code blocks unless lines end with two spaces.
  const parts = text.split(/(```[\s\S]*?```)/g);
  return parts
    .map((part, idx) => (idx % 2 === 1 ? part : part.replace(/(?<!  )\r?\n(?!\r?\n)/g, "  \n")))
    .join("");
}

function splitChatBubbles(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed || hasMarkdown(trimmed) || trimmed.length > 240) {
    return [trimmed];
  }
  const parts = trimmed
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length >= 2 && parts.length <= 4 && parts.every((p) => p.length <= 90)) {
    return parts;
  }
  return [trimmed];
}

export function splitWebhookMessages(content: string, maxChars = 3500): string[] {
  const bubbles = splitChatBubbles(content);
  const result: string[] = [];
  for (const bubble of bubbles) {
    if (!bubble) continue;
    if (bubble.length > maxChars) {
      result.push(...splitMarkdownChunks(bubble, maxChars));
    } else {
      result.push(bubble);
    }
  }
  return result;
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
      const delayMs = params.stickerDelayMs ?? 450 + Math.floor(Math.random() * 350);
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
    if (i > 0) {
      const delayMs = 450 + Math.floor(Math.random() * 400);
      await Bun.sleep(delayMs);
    }
    const bubble = bubbles[i]!;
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
  const ownerSet = new Set((options.ownerIds ?? []).map((id) => id.trim()).filter(Boolean));
  const logger = createDingTalkLogger();
  const client = new DWClient({
    clientId: options.clientId,
    clientSecret: options.clientSecret,
  });

  const { downloadImage, sendImage, sendMessage } = createDingTalkOpenApiClient(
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
    const prompt = isGroup && !isCommand ? `[群成员 ${senderName}]: ${rawContent}` : rawContent;
    const atUserId = isGroup ? data.senderStaffId : undefined;
    const logMeta: OutboundLogMeta = {
      logger,
      sessionId,
      conversationId: data.conversationId,
      isGroup,
    };
    const logScope = isGroup
      ? `[DingTalk Group ${data.conversationTitle ?? safeGroupId}]`
      : "[DingTalk C2C]";
    console.log(
      `${logScope} ${senderName}: ${rawContent}${parsed.downloadCodes.length > 0 ? ` [${parsed.downloadCodes.length} image(s)]` : ""}`
    );

    if (rawContent === "/id") {
      const lines = isGroup
        ? [
            "当前钉钉群聊投递标识：",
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

    const deliveryTarget: DeliveryTarget | undefined = isGroup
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

    const sendReply = async (rawReply: string) => {
      await deliverDingTalkReply({
        rawReply,
        stickers: options.stickers,
        deliveryTarget,
        logScope,
        sendWebhook: (text) => replyViaWebhook(webhook, text, atUserId, logMeta),
        sendProactive,
        sendSticker: async (filePath, stickerName) => {
          const imgStartedAt = Date.now();
          try {
            await sendImage({
              robotCode,
              isGroup,
              userId,
              conversationId: data.conversationId,
              filePath,
            });
            logger.log({
              type: "outbound_image",
              sessionId,
              conversationId: data.conversationId,
              isGroup,
              stickerName,
              filePath,
              ok: true,
              durationMs: Date.now() - imgStartedAt,
            });
          } catch (imgErr) {
            logger.log({
              type: "outbound_image",
              sessionId,
              conversationId: data.conversationId,
              isGroup,
              stickerName,
              filePath,
              ok: false,
              error: imgErr instanceof Error ? imgErr.message : String(imgErr),
              durationMs: Date.now() - imgStartedAt,
            });
            console.error(`${logScope} failed to send sticker (${stickerName}):`, imgErr);
          }
        },
      });
    };

    const downloadedImages: string[] = [];
    try {
      for (const code of parsed.downloadCodes) {
        downloadedImages.push(await downloadImage(code, robotCode));
      }
      const reply = await options.agent.ask(sessionId, prompt, {
        systemPromptFile: options.systemPromptFile,
        onProgress: sendReply,
        images: downloadedImages.length > 0 ? downloadedImages : undefined,
        actor: {
          channel: "dingtalk",
          isGroup,
          userId,
          isOwner: Boolean(
            (data.senderStaffId && ownerSet.has(data.senderStaffId)) ||
              (data.senderId && ownerSet.has(data.senderId))
          ),
          deliveryTarget,
        },
      });
      await sendReply(reply);
    } catch (err) {
      console.error(`${logScope} agent bridge error for ${userId}:`, err);
      try {
        await replyViaWebhook(webhook, "抱歉，处理消息时出错了，请稍后再试。", atUserId, logMeta);
      } catch (replyErr) {
        console.error(`${logScope} failed to send error reply:`, replyErr);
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
  });

  await client.connect();
  console.log("DingTalk Bot started (Stream C2C & Group -> agent bridge).");

  return {
    stop: () => client.disconnect(),
    sendProactive,
  };
}
