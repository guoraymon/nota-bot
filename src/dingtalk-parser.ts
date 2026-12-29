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

export const PASSTHROUGH_COMMANDS = new Set(["/reset", "/new", "/cancel", "/stop", "/id"]);
export const DEFAULT_IMAGE_ONLY_PROMPT = "请查看这张图片并回复我。";
export const DEFAULT_BARE_MENTION_PROMPT = "（仅 @ 了你，没有附带文字内容）";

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

export interface DingTalkBatchItem<TMeta = unknown> {
  parsed: { text: string; downloadCodes: string[] };
  meta: TMeta;
}

/**
 * Merge a burst of DingTalk messages from the same sender in the same chat.
 * Uses the latest item's metadata (e.g. freshest sessionWebhook) while joining texts
 * and preserving all image downloadCodes in order.
 */
export function mergeDingTalkBatch<TMeta>(
  items: readonly DingTalkBatchItem<TMeta>[]
): { rawContent: string; downloadCodes: string[]; latest: TMeta } {
  if (items.length === 0) {
    throw new Error("Cannot merge an empty DingTalk batch");
  }
  const texts: string[] = [];
  const downloadCodes: string[] = [];
  for (const item of items) {
    if (item.parsed.text.trim()) {
      texts.push(item.parsed.text.trim());
    }
    if (item.parsed.downloadCodes.length > 0) {
      downloadCodes.push(...item.parsed.downloadCodes);
    }
  }
  const rawContent = resolveDingTalkRawContent({
    text: texts.join("\n"),
    downloadCodes,
  });
  return {
    rawContent,
    downloadCodes,
    latest: items[items.length - 1]!.meta,
  };
}
