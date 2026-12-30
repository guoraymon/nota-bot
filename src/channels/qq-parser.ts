import { extname } from "node:path";
import type {
  QQBotInboundMessage,
  RefEntry,
  ResolvedQuote,
} from "@tencent-connect/qqbot-nodejs";
import {
  detectImageFormat,
  fetchAndNormalizeVideo,
  isVideoExtension,
  saveNormalizedImage,
  type ImageFormat,
  type NormalizedVideoResult,
  type VideoCache,
} from "../media";

export const QQ_PASSTHROUGH_COMMANDS = new Set(["/reset", "/new", "/cancel", "/stop"]);
export const QQ_ALL_COMMANDS = new Set(["/reset", "/new", "/cancel", "/stop", "/id"]);
export const DEFAULT_QQ_IMAGE_ONLY_PROMPT = "请查看这张图片并回复我。";
export const DEFAULT_QQ_VIDEO_ONLY_PROMPT = "请查看这个视频并回复我。";
export const DEFAULT_QQ_BARE_MENTION_PROMPT = "（仅 @ 了你，没有附带文字内容）";
export const MAX_QQ_IMAGES_PER_BATCH = 6;
export const MAX_QQ_VIDEOS_PER_BATCH = 2;
export const MAX_QQ_IMAGE_BYTES = 15 * 1024 * 1024;
export const QQ_IMAGE_FETCH_TIMEOUT_MS = 15_000;

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".apng", ".jfif"]);
const EMPTY_FACE_PLACEHOLDER_RE = /【表情:\s*未知表情】/g;

export type QQImageFormat = ImageFormat;

export interface QQAttachmentLike {
  content_type?: string;
  contentType?: string;
  url?: string;
  filename?: string;
  asr_refer_text?: string;
  asrText?: string;
}

export interface QQMentionedUser {
  readonly id: string;
  readonly name: string;
}

export interface ExtractedQQInput {
  /** Current message text (plus voice ASR / video / file placeholders; excludes image placeholders). */
  text: string;
  /** Formatted quote block when replying to a prior message (omitted for commands). */
  quoteBlock?: string;
  /** Clean command text, or quoteBlock + text. */
  combinedText: string;
  /** Deduplicated image URLs from quoted message and current message (empty for commands). */
  imageUrls: string[];
  /** Deduplicated video URLs from quoted message and current message (empty for commands). */
  videoUrls: string[];
  /** Deduplicated non-bot, non-@all mentioned users from the current message (empty for commands). */
  mentionedUsers: QQMentionedUser[];
  /** Whether the current message carries any attachment. */
  hasMedia: boolean;
  /** True when the current message has no human text and no voice ASR text. */
  isMediaOnly: boolean;
  /** True when replying to a message indexed as sent by this bot. */
  isReplyToBot: boolean;
  /** True when replying to a message not sent by this bot. */
  isReplyToOther: boolean;
  /** True when mentions explicitly include another user/bot (excluding self and @all). */
  hasMentionOthers: boolean;
  /** True when mentions include @all. */
  hasMentionEveryone: boolean;
  /** Compact summary suitable for group history buffering (never downloads images). */
  historySummary: string;
}

export interface QQBatchItem<TMeta = unknown> {
  parsed: ExtractedQQInput;
  meta: TMeta;
}

export function normalizeQQAttachmentUrl(rawUrl?: string): string | undefined {
  if (!rawUrl) return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("//")) {
    return `https:${trimmed}`;
  }
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return trimmed;
  }
  return undefined;
}

function getFileExtension(nameOrUrl?: string): string {
  if (!nameOrUrl) return "";
  try {
    const pathname =
      nameOrUrl.startsWith("http://") || nameOrUrl.startsWith("https://")
        ? new URL(nameOrUrl).pathname
        : nameOrUrl;
    return extname(pathname).toLowerCase();
  } catch {
    return extname(nameOrUrl).toLowerCase();
  }
}

export function isQQImageAttachment(att: QQAttachmentLike): boolean {
  const ct = (att.content_type ?? att.contentType ?? "").toLowerCase();
  if (ct.startsWith("image/")) return true;
  if (IMAGE_EXTS.has(getFileExtension(att.filename))) return true;
  if (IMAGE_EXTS.has(getFileExtension(att.url))) return true;
  return false;
}

function isAudioAttachment(att: QQAttachmentLike): boolean {
  const ct = (att.content_type ?? att.contentType ?? "").toLowerCase();
  return ct.startsWith("audio/") || ct === "voice";
}

export function isQQVideoAttachment(att: QQAttachmentLike): boolean {
  const ct = (att.content_type ?? att.contentType ?? "").toLowerCase();
  if (ct.startsWith("video/")) return true;
  if (isVideoExtension(att.filename)) return true;
  if (isVideoExtension(att.url)) return true;
  return false;
}

function isVideoAttachment(att: QQAttachmentLike): boolean {
  return isQQVideoAttachment(att);
}

function appendUniqueUrl(target: string[], rawUrl?: string): void {
  const normalized = normalizeQQAttachmentUrl(rawUrl);
  if (normalized && !target.includes(normalized)) {
    target.push(normalized);
  }
}

function summarizeAttachments(
  attachments: readonly QQAttachmentLike[] | undefined,
  options: {
    collectImages: boolean;
    includeImagePlaceholder: boolean;
    imagePlaceholder?: string;
    collectVideos?: boolean;
    includeVideoPlaceholder?: boolean;
  }
): {
  placeholders: string[];
  imageUrls: string[];
  videoUrls: string[];
  hasVoiceText: boolean;
} {
  const placeholders: string[] = [];
  const imageUrls: string[] = [];
  const videoUrls: string[] = [];
  let hasVoiceText = false;
  const imagePlaceholder = options.imagePlaceholder ?? "[图片]";
  const collectVideos = options.collectVideos ?? false;
  const includeVideoPlaceholder = options.includeVideoPlaceholder ?? true;

  if (!attachments || attachments.length === 0) {
    return { placeholders, imageUrls, videoUrls, hasVoiceText };
  }

  for (const att of attachments) {
    if (isQQImageAttachment(att)) {
      if (options.collectImages) {
        appendUniqueUrl(imageUrls, att.url);
      }
      if (options.includeImagePlaceholder) {
        placeholders.push(imagePlaceholder);
      }
    } else if (isAudioAttachment(att)) {
      const asr = (att.asr_refer_text ?? att.asrText ?? "").trim();
      if (asr) {
        placeholders.push(`[语音转文字: ${asr}]`);
        hasVoiceText = true;
      } else {
        placeholders.push("[语音]");
      }
    } else if (isVideoAttachment(att)) {
      const normalizedVideoUrl = normalizeQQAttachmentUrl(att.url);
      if (collectVideos && normalizedVideoUrl) {
        appendUniqueUrl(videoUrls, normalizedVideoUrl);
      }
      if (includeVideoPlaceholder || !normalizedVideoUrl) {
        placeholders.push("[视频]");
      }
    } else {
      placeholders.push(att.filename ? `[文件: ${att.filename}]` : "[文件]");
    }
  }

  return { placeholders, imageUrls, videoUrls, hasVoiceText };
}

function buildQuoteInfo(
  quote: ResolvedQuote | undefined,
  refEntry: RefEntry | undefined
): { quoteBlock?: string; quoteImageUrls: string[]; quoteVideoUrls: string[]; replyLabel?: string } {
  if (!quote && !refEntry) {
    return { quoteImageUrls: [], quoteVideoUrls: [] };
  }

  const effectiveEntry = quote?.entry ?? refEntry;
  const senderLabel = effectiveEntry?.isBot
    ? "你"
    : effectiveEntry?.senderName?.trim() ||
      (effectiveEntry?.senderId ? effectiveEntry.senderId.slice(0, 8) : undefined);
  const label = senderLabel ? `引用 ${senderLabel} 的消息` : "引用消息";
  const replyLabel = senderLabel ? `[回复 ${senderLabel}]` : "[回复消息]";

  const quoteImageUrls: string[] = [];
  const quoteVideoUrls: string[] = [];
  const bodyLines: string[] = [];

  const rawText = (quote?.rawContent ?? quote?.entry?.content ?? refEntry?.content ?? "").trim();
  if (rawText) {
    bodyLines.push(...rawText.split(/\r?\n/));
  }

  if (quote?.attachments && quote.attachments.length > 0) {
    const attSummary = summarizeAttachments(quote.attachments, {
      collectImages: true,
      includeImagePlaceholder: true,
      collectVideos: true,
      includeVideoPlaceholder: true,
    });
    for (const url of attSummary.imageUrls) {
      appendUniqueUrl(quoteImageUrls, url);
    }
    for (const url of attSummary.videoUrls) {
      appendUniqueUrl(quoteVideoUrls, url);
    }
    if (bodyLines.length === 0 || attSummary.placeholders.some((p) => p !== "[图片]")) {
      bodyLines.push(...attSummary.placeholders);
    } else if (attSummary.placeholders.length > 0) {
      bodyLines.push(...attSummary.placeholders);
    }
  }

  if (bodyLines.length === 0) {
    const fallbackText = quote?.text?.trim();
    if (fallbackText && fallbackText !== "[empty message]") {
      bodyLines.push(...fallbackText.split(/\r?\n/));
    }
  }

  if (bodyLines.length === 0 && quoteImageUrls.length === 0 && quoteVideoUrls.length === 0) {
    return { quoteImageUrls: [], quoteVideoUrls: [] };
  }

  const quotedBody = (
    bodyLines.length > 0 ? bodyLines : quoteVideoUrls.length > 0 ? ["[视频]"] : ["[图片]"]
  )
    .map((line) => `> ${line}`)
    .join("\n");
  return {
    quoteBlock: `[${label}]\n${quotedBody}`,
    quoteImageUrls,
    quoteVideoUrls,
    replyLabel,
  };
}

export function stripQQBotMentions(
  content: string,
  mentions?: QQBotInboundMessage["mentions"],
  botAppId?: string
): string {
  const selfIds = new Set<string>();
  const trimmedAppId = botAppId?.trim();
  if (trimmedAppId) {
    selfIds.add(trimmedAppId);
  }
  if (Array.isArray(mentions)) {
    for (const m of mentions) {
      if (!m || m.is_you !== true) continue;
      const record = m as Record<string, unknown>;
      for (const candidate of [m.id, m.member_openid, m.user_openid, record.bot_openid]) {
        if (typeof candidate === "string") {
          const trimmed = candidate.trim();
          if (trimmed) {
            selfIds.add(trimmed);
          }
        }
      }
    }
  }

  let result = content;
  for (const id of selfIds) {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    result = result.replace(new RegExp(`<@!?${escaped}>\\s*`, "g"), "");
  }
  return result.trim();
}

export function normalizeQQMentions(
  content: string,
  mentions?: QQBotInboundMessage["mentions"],
  botAppId?: string
): string {
  let result = stripQQBotMentions(content, mentions, botAppId);
  if (Array.isArray(mentions)) {
    for (const m of mentions) {
      if (!m || m.is_you === true || m.scope === "all") continue;
      const displayName = (m.nickname ?? m.username ?? "").trim();
      if (!displayName) continue;
      for (const candidate of [m.id, m.member_openid, m.user_openid]) {
        if (typeof candidate !== "string") continue;
        const trimmed = candidate.trim();
        if (!trimmed) continue;
        const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        result = result.replace(new RegExp(`<@!?${escaped}>`, "g"), `@${displayName}`);
      }
    }
  }
  return result.trim();
}

export function mergeQQImageUrls(
  backgroundUrls: readonly string[],
  currentUrls: readonly string[],
  maxCount = MAX_QQ_IMAGES_PER_BATCH
): string[] {
  const limit = Math.max(0, maxCount);
  if (limit === 0) return [];

  const keptCurrent: string[] = [];
  const currentSet = new Set<string>();
  for (const url of currentUrls) {
    if (!url || currentSet.has(url)) continue;
    currentSet.add(url);
    keptCurrent.push(url);
    if (keptCurrent.length >= limit) {
      return keptCurrent;
    }
  }

  const remaining = limit - keptCurrent.length;
  const uniqueBackground: string[] = [];
  const bgSet = new Set<string>();
  for (const url of backgroundUrls) {
    if (!url || currentSet.has(url) || bgSet.has(url)) continue;
    bgSet.add(url);
    uniqueBackground.push(url);
  }

  const keptBackground = remaining > 0 ? uniqueBackground.slice(-remaining) : [];
  return [...keptBackground, ...keptCurrent];
}

export function extractQQMentionedUsers(
  mentions?: QQBotInboundMessage["mentions"]
): QQMentionedUser[] {
  if (!Array.isArray(mentions)) return [];
  const seen = new Set<string>();
  const result: QQMentionedUser[] = [];
  for (const m of mentions) {
    if (!m || m.is_you === true || m.scope === "all") continue;
    let id: string | undefined;
    for (const candidate of [m.member_openid, m.user_openid, m.id]) {
      if (typeof candidate === "string") {
        const trimmed = candidate.trim();
        if (trimmed) {
          id = trimmed;
          break;
        }
      }
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = (m.nickname ?? m.username ?? "").trim() || id.slice(0, 8);
    result.push({ id, name });
  }
  return result;
}

export function extractQQInput(params: {
  msg: Pick<
    QQBotInboundMessage,
    "content" | "attachments" | "refMsgIdx" | "mentions" | "rawEventType"
  >;
  quote?: ResolvedQuote;
  refEntry?: RefEntry;
}): ExtractedQQInput {
  const { msg, quote, refEntry } = params;
  const normalizedText = normalizeQQMentions(msg.content ?? "", msg.mentions);
  const isCommand = QQ_ALL_COMMANDS.has(normalizedText);
  const mentionedUsers = isCommand ? [] : extractQQMentionedUsers(msg.mentions);

  const currentAtts = summarizeAttachments(msg.attachments, {
    collectImages: !isCommand,
    includeImagePlaceholder: false,
    collectVideos: !isCommand,
    includeVideoPlaceholder: false,
  });
  const strippedFaceText = normalizedText
    .replace(EMPTY_FACE_PLACEHOLDER_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  const isStickerAttachment =
    !isCommand && currentAtts.imageUrls.length > 0 && strippedFaceText !== normalizedText;
  const rawText = isStickerAttachment ? strippedFaceText : normalizedText;

  const historyAtts = summarizeAttachments(msg.attachments, {
    collectImages: false,
    includeImagePlaceholder: true,
    imagePlaceholder: isStickerAttachment ? "[表情包]" : "[图片]",
    collectVideos: false,
    includeVideoPlaceholder: true,
  });

  const hasQuoteRef = Boolean(msg.refMsgIdx || quote?.refKey);
  const isReplyToBot = Boolean(quote?.entry?.isBot || refEntry?.isBot);
  const isReplyToOther = hasQuoteRef && !isReplyToBot;

  const hasMentionOthers =
    Array.isArray(msg.mentions) &&
    msg.mentions.some((m) => m && m.is_you !== true && m.scope !== "all");
  const hasMentionEveryone =
    Array.isArray(msg.mentions) && msg.mentions.some((m) => m?.scope === "all");

  const hasMedia = Boolean(msg.attachments && msg.attachments.length > 0);
  const isMediaOnly = !rawText && !currentAtts.hasVoiceText;

  const textParts: string[] = [];
  if (rawText) textParts.push(rawText);
  textParts.push(...currentAtts.placeholders);
  const text = textParts.join("\n").trim();

  const historyParts: string[] = [];
  const quoteInfo = buildQuoteInfo(quote, refEntry);
  if (quoteInfo.replyLabel) {
    historyParts.push(quoteInfo.replyLabel);
  }
  if (rawText) historyParts.push(rawText);
  historyParts.push(...historyAtts.placeholders);
  const historySummary = historyParts.join(" ").trim();

  if (isCommand) {
    return {
      text: rawText,
      combinedText: rawText,
      imageUrls: [],
      videoUrls: [],
      mentionedUsers: [],
      hasMedia: false,
      isMediaOnly: false,
      isReplyToBot,
      isReplyToOther,
      hasMentionOthers,
      hasMentionEveryone,
      historySummary: rawText,
    };
  }

  const imageUrls: string[] = [];
  for (const url of quoteInfo.quoteImageUrls) {
    appendUniqueUrl(imageUrls, url);
  }
  for (const url of currentAtts.imageUrls) {
    appendUniqueUrl(imageUrls, url);
  }

  const videoUrls: string[] = [];
  for (const url of quoteInfo.quoteVideoUrls) {
    appendUniqueUrl(videoUrls, url);
  }
  for (const url of currentAtts.videoUrls) {
    appendUniqueUrl(videoUrls, url);
  }

  const combinedText = quoteInfo.quoteBlock
    ? text
      ? `${quoteInfo.quoteBlock}\n\n${text}`
      : quoteInfo.quoteBlock
    : text;

  return {
    text,
    quoteBlock: quoteInfo.quoteBlock,
    combinedText,
    imageUrls,
    videoUrls,
    mentionedUsers,
    hasMedia,
    isMediaOnly,
    isReplyToBot,
    isReplyToOther,
    hasMentionOthers,
    hasMentionEveryone,
    historySummary,
  };
}

export function resolveQQRawContent(parsed: {
  combinedText: string;
  imageUrls: readonly string[];
  videoUrls?: readonly string[];
}): string {
  if (parsed.combinedText.trim()) return parsed.combinedText.trim();
  if (parsed.imageUrls.length > 0) return DEFAULT_QQ_IMAGE_ONLY_PROMPT;
  if (parsed.videoUrls && parsed.videoUrls.length > 0) return DEFAULT_QQ_VIDEO_ONLY_PROMPT;
  return DEFAULT_QQ_BARE_MENTION_PROMPT;
}

export function mergeQQBatch<TMeta>(
  items: readonly QQBatchItem<TMeta>[]
): {
  rawContent: string;
  imageUrls: string[];
  videoUrls: string[];
  mentionedUsers: QQMentionedUser[];
  latest: TMeta;
} {
  if (items.length === 0) {
    throw new Error("Cannot merge an empty QQ batch");
  }
  const texts: string[] = [];
  const imageUrls: string[] = [];
  const videoUrls: string[] = [];
  const mentionedUsers: QQMentionedUser[] = [];
  const seenMentionIds = new Set<string>();
  for (const item of items) {
    const trimmed = item.parsed.combinedText.trim();
    if (trimmed) {
      texts.push(trimmed);
    }
    for (const url of item.parsed.imageUrls) {
      if (!imageUrls.includes(url)) {
        imageUrls.push(url);
        if (imageUrls.length >= MAX_QQ_IMAGES_PER_BATCH) {
          break;
        }
      }
    }
    for (const url of item.parsed.videoUrls) {
      if (!videoUrls.includes(url) && videoUrls.length < MAX_QQ_VIDEOS_PER_BATCH) {
        videoUrls.push(url);
      }
    }
    for (const user of item.parsed.mentionedUsers) {
      if (!seenMentionIds.has(user.id)) {
        seenMentionIds.add(user.id);
        mentionedUsers.push(user);
      }
    }
  }
  const combinedText = texts.join("\n");
  return {
    rawContent: resolveQQRawContent({ combinedText, imageUrls, videoUrls }),
    imageUrls: imageUrls.slice(0, MAX_QQ_IMAGES_PER_BATCH),
    videoUrls: videoUrls.slice(0, MAX_QQ_VIDEOS_PER_BATCH),
    mentionedUsers,
    latest: items[items.length - 1]!.meta,
  };
}

export const detectQQImageFormat = detectImageFormat;

export function saveNormalizedQQImage(
  bytes: Uint8Array,
  options: {
    contentType?: string | null;
    url?: string;
    dir?: string;
    ffmpegBin?: string | null;
    ffprobeBin?: string | null;
  } = {}
): Promise<string> {
  return saveNormalizedImage(bytes, { ...options, sourceLabel: "QQ" });
}

export async function downloadQQImage(rawUrl: string): Promise<string> {
  const url = normalizeQQAttachmentUrl(rawUrl);
  if (!url) {
    throw new Error(`Invalid QQ image URL: ${rawUrl}`);
  }
  const res = await fetch(url, {
    signal: AbortSignal.timeout(QQ_IMAGE_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`QQ image download failed (${res.status}): ${url}`);
  }
  const contentLength = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_QQ_IMAGE_BYTES) {
    throw new Error(`QQ image exceeds size limit (${contentLength} bytes > ${MAX_QQ_IMAGE_BYTES})`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > MAX_QQ_IMAGE_BYTES) {
    throw new Error(`QQ image exceeds size limit (${bytes.byteLength} bytes > ${MAX_QQ_IMAGE_BYTES})`);
  }
  return saveNormalizedQQImage(bytes, {
    contentType: res.headers.get("content-type"),
    url,
  });
}

export async function downloadQQVideo(
  rawUrl: string,
  options?: { videoCache?: VideoCache; sessionId?: string }
): Promise<NormalizedVideoResult> {
  const url = normalizeQQAttachmentUrl(rawUrl);
  if (!url) {
    throw new Error(`Invalid QQ video URL: ${rawUrl}`);
  }
  return fetchAndNormalizeVideo(url, {
    sourceLabel: "QQ",
    videoCache: options?.videoCache,
    sessionId: options?.sessionId,
  });
}
