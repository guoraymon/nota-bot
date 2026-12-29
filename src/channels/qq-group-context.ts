import { QQ_ALL_COMMANDS } from "./qq-parser";

export interface GroupHistoryEntry {
  readonly seq: number;
  readonly messageId: string;
  readonly senderId: string;
  readonly senderName: string;
  readonly text: string;
  readonly imageUrls?: readonly string[];
  readonly timestamp: number;
  readonly isBot?: boolean;
}

export interface UnreadGroupContext {
  readonly context?: string;
  readonly imageUrls: string[];
}

export interface GroupContextBufferOptions {
  /** Max buffered entries retained per group. Default: 40. */
  maxEntriesPerGroup?: number;
  /** Max unread entries injected into a single main-session turn. Default: 15. */
  maxInjectEntries?: number;
  /** Max chars kept per entry after whitespace normalization. Default: 240. */
  maxEntryChars?: number;
  /** Max total chars of the formatted background block. Default: 2000. */
  maxBlockChars?: number;
}

export interface RecordGroupMessageInput {
  messageId: string;
  senderId: string;
  senderName: string;
  text: string;
  imageUrls?: readonly string[];
  timestamp?: number;
  isBot?: boolean;
}

interface GroupBucket {
  entries: GroupHistoryEntry[];
  nextSeq: number;
  lastInjectedSeq: number;
}

const CONTEXT_HEADER =
  "[近期群聊背景（以下为刚才未直接触发你的群内发言，仅作上下文参考）]";

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatTimeHHMM(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function normalizeEntryText(raw: string, maxChars: number): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 1))}…`;
}

export class GroupContextBuffer {
  private readonly maxEntriesPerGroup: number;
  private readonly maxInjectEntries: number;
  private readonly maxEntryChars: number;
  private readonly maxBlockChars: number;
  private readonly groups = new Map<string, GroupBucket>();

  constructor(options: GroupContextBufferOptions = {}) {
    this.maxEntriesPerGroup = Math.max(1, options.maxEntriesPerGroup ?? 40);
    this.maxInjectEntries = Math.max(1, options.maxInjectEntries ?? 15);
    this.maxEntryChars = Math.max(20, options.maxEntryChars ?? 240);
    this.maxBlockChars = Math.max(100, options.maxBlockChars ?? 2000);
  }

  private getOrCreate(groupKey: string): GroupBucket {
    let bucket = this.groups.get(groupKey);
    if (!bucket) {
      bucket = { entries: [], nextSeq: 0, lastInjectedSeq: 0 };
      this.groups.set(groupKey, bucket);
    }
    return bucket;
  }

  record(groupKey: string, input: RecordGroupMessageInput): GroupHistoryEntry | undefined {
    const trimmedRaw = input.text.trim();
    if (!trimmedRaw) return undefined;
    if (!input.isBot && QQ_ALL_COMMANDS.has(trimmedRaw)) return undefined;

    const bucket = this.getOrCreate(groupKey);
    const existing = bucket.entries.find((e) => e.messageId === input.messageId);
    if (existing) return existing;

    const uniqueImageUrls: string[] = [];
    if (input.imageUrls && input.imageUrls.length > 0) {
      for (const rawUrl of input.imageUrls) {
        const trimmedUrl = rawUrl.trim();
        if (trimmedUrl && !uniqueImageUrls.includes(trimmedUrl)) {
          uniqueImageUrls.push(trimmedUrl);
        }
      }
    }

    const entry: GroupHistoryEntry = {
      seq: ++bucket.nextSeq,
      messageId: input.messageId,
      senderId: input.senderId,
      senderName: input.senderName.trim() || input.senderId.slice(0, 8),
      text: normalizeEntryText(trimmedRaw, this.maxEntryChars),
      imageUrls: uniqueImageUrls.length > 0 ? uniqueImageUrls : undefined,
      timestamp: input.timestamp ?? Date.now(),
      isBot: input.isBot ? true : undefined,
    };

    bucket.entries.push(entry);
    if (bucket.entries.length > this.maxEntriesPerGroup) {
      bucket.entries.splice(0, bucket.entries.length - this.maxEntriesPerGroup);
    }
    return entry;
  }

  /**
   * Record the bot's own outbound reply so the interjection judge sees recent bot context,
   * while advancing `lastInjectedSeq` so it is not re-injected back into the main session.
   */
  recordBotReply(groupKey: string, text: string, timestamp = Date.now()): GroupHistoryEntry | undefined {
    const bucket = this.getOrCreate(groupKey);
    const entry = this.record(groupKey, {
      messageId: `bot-${timestamp}-${bucket.nextSeq + 1}`,
      senderId: "bot",
      senderName: "你",
      text,
      timestamp,
      isBot: true,
    });
    if (entry && entry.seq > bucket.lastInjectedSeq) {
      bucket.lastInjectedSeq = entry.seq;
    }
    return entry;
  }

  /**
   * Consume unread non-bot messages and their buffered image URLs since the last injection cursor.
   * Always advances the cursor to `nextSeq` so messages are injected at most once.
   */
  consumeUnread(
    groupKey: string,
    excludeMessageIds?: ReadonlySet<string>
  ): UnreadGroupContext {
    const bucket = this.groups.get(groupKey);
    if (!bucket) return { imageUrls: [] };

    const unread = bucket.entries.filter(
      (e) =>
        e.seq > bucket.lastInjectedSeq &&
        !e.isBot &&
        !(excludeMessageIds && excludeMessageIds.has(e.messageId))
    );
    bucket.lastInjectedSeq = bucket.nextSeq;

    if (unread.length === 0) return { imageUrls: [] };

    const slice = unread.slice(-this.maxInjectEntries);
    const lines: string[] = [];
    const keptEntries: GroupHistoryEntry[] = [];
    let usedChars = CONTEXT_HEADER.length;

    // Walk newest -> oldest to keep the most recent messages when hitting maxBlockChars.
    for (let i = slice.length - 1; i >= 0; i--) {
      const e = slice[i]!;
      const line = `- [${formatTimeHHMM(e.timestamp)}] ${e.senderName}: ${e.text}`;
      if (lines.length > 0 && usedChars + 1 + line.length > this.maxBlockChars) {
        break;
      }
      lines.unshift(line);
      keptEntries.unshift(e);
      usedChars += 1 + line.length;
    }

    const imageUrls: string[] = [];
    for (const entry of keptEntries) {
      if (!entry.imageUrls) continue;
      for (const url of entry.imageUrls) {
        if (!imageUrls.includes(url)) {
          imageUrls.push(url);
        }
      }
    }

    return {
      context: lines.length > 0 ? `${CONTEXT_HEADER}\n${lines.join("\n")}` : undefined,
      imageUrls,
    };
  }

  /**
   * Consume unread non-bot messages since the last injection cursor.
   * Always advances the cursor to `nextSeq` so messages are injected at most once.
   */
  consumeUnreadContext(
    groupKey: string,
    excludeMessageIds?: ReadonlySet<string>
  ): string | undefined {
    return this.consumeUnread(groupKey, excludeMessageIds).context;
  }

  getRecentForJudge(groupKey: string, limit = 15): readonly GroupHistoryEntry[] {
    const bucket = this.groups.get(groupKey);
    if (!bucket || limit <= 0) return [];
    return bucket.entries.slice(-limit);
  }

  getLatestSeq(groupKey: string): number {
    return this.groups.get(groupKey)?.nextSeq ?? 0;
  }

  reset(groupKey: string): void {
    const bucket = this.groups.get(groupKey);
    if (!bucket) return;
    bucket.entries.length = 0;
    bucket.lastInjectedSeq = bucket.nextSeq;
  }
}
