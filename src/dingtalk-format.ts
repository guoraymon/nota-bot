import { splitMarkdownChunks } from "./delivery";

export function hasMarkdown(text: string): boolean {
  return /(^|\n)\s*(#{1,6}\s|[-*+]\s|\d+\.\s|```|>)|\*\*[^*]+\*\*|`[^`]+`/.test(text);
}

export function extractTitle(text: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.replace(/^[#>*\-\s`]+/, "").replace(/[*`]/g, "").trim())
    .find((line) => line.length > 0);
  return (firstLine ?? "消息回复").slice(0, 32);
}

export function normalizeDingTalkMarkdown(text: string): string {
  // DingTalk collapses single newlines outside fenced code blocks unless lines end with two spaces.
  const parts = text.split(/(```[\s\S]*?```)/g);
  return parts
    .map((part, idx) => (idx % 2 === 1 ? part : part.replace(/(?<!  )\r?\n(?!\r?\n)/g, "  \n")))
    .join("");
}

export function splitChatBubbles(text: string): string[] {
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
