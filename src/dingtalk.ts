import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DWClient, TOPIC_ROBOT, type DWClientDownStream } from "dingtalk-stream";
import type { AgentBridge } from "./agent-bridge";

export interface DingTalkBotOptions {
  clientId: string;
  clientSecret: string;
  agent: AgentBridge;
  systemPromptFile?: string;
}

interface DingTalkRichTextItem {
  text?: string;
  downloadCode?: string;
  type?: string;
}

interface DingTalkRobotMessage {
  conversationType?: string;
  conversationId?: string;
  conversationTitle?: string;
  msgtype?: string;
  robotCode?: string;
  senderId?: string;
  senderStaffId?: string;
  senderNick?: string;
  sessionWebhook?: string;
  text?: {
    content?: string;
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

function createDingTalkDownloader(clientId: string, clientSecret: string) {
  let cachedToken: { token: string; expiresAt: number } | undefined;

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

  return async function downloadImage(downloadCode: string, robotCode: string): Promise<string> {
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
  };
}

function extractDingTalkInput(data: DingTalkRobotMessage): { text: string; downloadCodes: string[] } | undefined {
  if (data.msgtype === "text") {
    const text = data.text?.content?.trim() ?? "";
    return text ? { text, downloadCodes: [] } : undefined;
  }
  if (data.msgtype === "picture") {
    const code = data.content?.downloadCode;
    return code ? { text: "", downloadCodes: [code] } : undefined;
  }
  if (data.msgtype === "richText" && Array.isArray(data.content?.richText)) {
    const texts: string[] = [];
    const downloadCodes: string[] = [];
    for (const item of data.content.richText) {
      if (item.text?.trim()) {
        texts.push(item.text.trim());
      }
      if (item.downloadCode) {
        downloadCodes.push(item.downloadCode);
      }
    }
    if (texts.length === 0 && downloadCodes.length === 0) {
      return undefined;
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

async function replyViaWebhook(sessionWebhook: string, content: string, atUserId?: string): Promise<void> {
  const bubbles = splitChatBubbles(content);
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

    const res = await fetch(sessionWebhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`DingTalk webhook failed (${res.status}): ${body}`);
    }
  }
}

export async function startDingTalkBot(options: DingTalkBotOptions): Promise<{ stop: () => void }> {
  const client = new DWClient({
    clientId: options.clientId,
    clientSecret: options.clientSecret,
  });

  const downloadImage = createDingTalkDownloader(options.clientId, options.clientSecret);

  client.registerCallbackListener(TOPIC_ROBOT, async (res: DWClientDownStream) => {
    // Ack immediately so DingTalk does not retry while pi is processing.
    client.socketCallBackResponse(res.headers.messageId, {});

    let data: DingTalkRobotMessage;
    try {
      data = JSON.parse(res.data) as DingTalkRobotMessage;
    } catch (err) {
      console.error("[DingTalk] failed to parse event data:", err);
      return;
    }

    // Handle both 1:1 private messages ("1") and group @-mentions ("2").
    const isGroup = data.conversationType === "2";
    if (data.conversationType !== "1" && !isGroup) {
      return;
    }

    const parsed = extractDingTalkInput(data);
    const webhook = data.sessionWebhook;
    const userId = data.senderStaffId ?? data.senderId;

    if (!parsed || !webhook || !userId) {
      return;
    }
    if (isGroup && !data.conversationId) {
      return;
    }

    const robotCode = data.robotCode ?? options.clientId;
    const rawContent = parsed.text || "请查看这张图片并回复我。";
    const senderName = data.senderNick ?? userId;
    const safeGroupId = data.conversationId?.replace(/[^a-zA-Z0-9_-]/g, "_");
    const sessionId = isGroup ? `dingtalk-group-${safeGroupId}` : `dingtalk-c2c-${userId}`;
    const prompt = isGroup ? `[群成员 ${senderName}]: ${rawContent}` : rawContent;
    const atUserId = isGroup ? data.senderStaffId : undefined;
    const logScope = isGroup
      ? `[DingTalk Group ${data.conversationTitle ?? safeGroupId}]`
      : "[DingTalk C2C]";
    console.log(
      `${logScope} ${senderName}: ${rawContent}${parsed.downloadCodes.length > 0 ? ` [${parsed.downloadCodes.length} image(s)]` : ""}`
    );

    const downloadedImages: string[] = [];
    try {
      for (const code of parsed.downloadCodes) {
        downloadedImages.push(await downloadImage(code, robotCode));
      }
      const reply = await options.agent.ask(sessionId, prompt, {
        systemPromptFile: options.systemPromptFile,
        onProgress: (text) => replyViaWebhook(webhook, text, atUserId),
        images: downloadedImages.length > 0 ? downloadedImages : undefined,
      });
      await replyViaWebhook(webhook, reply, atUserId);
    } catch (err) {
      console.error(`${logScope} agent bridge error for ${userId}:`, err);
      try {
        await replyViaWebhook(webhook, "抱歉，处理消息时出错了，请稍后再试。", atUserId);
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
  };
}
