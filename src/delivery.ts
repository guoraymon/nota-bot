import type { DeliveryTarget } from "./scheduler/types";

export interface DeliverySender {
  send(target: DeliveryTarget, content: string): Promise<void>;
}

export interface DeliverySendResult {
  readonly target: DeliveryTarget;
  readonly ok: boolean;
  readonly error?: string;
}

/**
 * Split long Markdown reports into chunks within `maxChars`.
 * Splits preferentially at headings (##/###), blank lines, then single newlines,
 * while avoiding breaking fenced code blocks mid-block whenever possible.
 */
export function splitMarkdownChunks(text: string, maxChars = 3500): string[] {
  const trimmed = text.trim();
  if (!trimmed) {
    return [];
  }
  if (trimmed.length <= maxChars) {
    return [trimmed];
  }

  const lines = trimmed.split(/\r?\n/);
  const chunks: string[] = [];
  let current: string[] = [];
  let currentLen = 0;
  let inFence = false;

  const flush = () => {
    const body = current.join("\n").trim();
    if (body) {
      chunks.push(body);
    }
    current = [];
    currentLen = 0;
  };

  for (const line of lines) {
    const isFenceToggle = /^\s*```/.test(line);
    const isHeading = !inFence && /^#{1,3}\s+/.test(line);
    const lineLen = line.length + (current.length > 0 ? 1 : 0);

    if (line.length > maxChars) {
      // Hard-split a single oversized line.
      flush();
      for (let i = 0; i < line.length; i += maxChars) {
        chunks.push(line.slice(i, i + maxChars));
      }
      if (isFenceToggle) inFence = !inFence;
      continue;
    }

    const shouldSplitForHeading =
      isHeading && current.length > 0 && currentLen >= Math.floor(maxChars * 0.4);
    const wouldOverflow = current.length > 0 && currentLen + lineLen > maxChars;

    if (shouldSplitForHeading || (wouldOverflow && !inFence)) {
      flush();
    } else if (wouldOverflow && inFence) {
      // Close the fence cleanly, flush, and reopen on the next chunk.
      current.push("```");
      flush();
      current.push("```");
      currentLen = 3;
    }

    current.push(line);
    currentLen += current.length === 1 ? line.length : line.length + 1;
    if (isFenceToggle) {
      inFence = !inFence;
    }
  }

  flush();
  return chunks;
}

/**
 * Registry mapping channel keys (and per-channel defaults) to proactive outbound senders.
 */
export class OutboundDeliveryRegistry {
  private readonly byKey = new Map<string, DeliverySender>();
  private readonly defaults = new Map<string, DeliverySender>();

  register(channel: DeliveryTarget["channel"], channelKey: string, sender: DeliverySender): void {
    const key = `${channel}:${channelKey}`;
    this.byKey.set(key, sender);
    if (!this.defaults.has(channel)) {
      this.defaults.set(channel, sender);
    }
  }

  private resolveSender(target: DeliveryTarget): DeliverySender | undefined {
    if (target.channelKey) {
      return this.byKey.get(`${target.channel}:${target.channelKey}`);
    }
    return this.defaults.get(target.channel);
  }

  hasTarget(target: DeliveryTarget): boolean {
    if (!this.resolveSender(target)) {
      return false;
    }
    if (target.channel === "dingtalk") {
      return target.isGroup ? Boolean(target.conversationId) : Boolean(target.userId);
    }
    return Boolean(target.targetId);
  }

  async send(target: DeliveryTarget, content: string): Promise<void> {
    const sender = this.resolveSender(target);
    if (!sender) {
      throw new Error(
        `No delivery sender registered for ${target.channel}${target.channelKey ? `:${target.channelKey}` : ""}`
      );
    }
    await sender.send(target, content);
  }

  async sendAll(
    targets: readonly DeliveryTarget[],
    content: string
  ): Promise<DeliverySendResult[]> {
    const results: DeliverySendResult[] = [];
    for (const target of targets) {
      try {
        await this.send(target, content);
        results.push({ target, ok: true });
      } catch (err) {
        results.push({
          target,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return results;
  }
}

export function formatDeliveryTargetSummary(target: DeliveryTarget): string {
  if (target.channel === "dingtalk") {
    const prefix = target.channelKey ? `dingtalk:${target.channelKey}` : "dingtalk";
    return target.isGroup
      ? `${prefix} group:${target.conversationId ?? "?"}`
      : `${prefix} c2c:${target.userId ?? "?"}`;
  }
  const prefix = target.channelKey ? `qq:${target.channelKey}` : "qq";
  return target.isGroup ? `${prefix} group:${target.targetId}` : `${prefix} c2c:${target.targetId}`;
}
