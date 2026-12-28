import { DWClient, TOPIC_ROBOT, type DWClientDownStream } from "dingtalk-stream";
import type { AgentBridge } from "./agent-bridge";

export interface DingTalkBotOptions {
  clientId: string;
  clientSecret: string;
  agent: AgentBridge;
  systemPromptFile?: string;
}

interface DingTalkRobotMessage {
  conversationType?: string;
  msgtype?: string;
  senderId?: string;
  senderStaffId?: string;
  senderNick?: string;
  sessionWebhook?: string;
  text?: {
    content?: string;
  };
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

async function replyViaWebhook(sessionWebhook: string, content: string): Promise<void> {
  const payload = hasMarkdown(content)
    ? {
        msgtype: "markdown",
        markdown: {
          title: extractTitle(content),
          text: normalizeDingTalkMarkdown(content),
        },
      }
    : {
        msgtype: "text",
        text: { content },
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

export async function startDingTalkBot(options: DingTalkBotOptions): Promise<{ stop: () => void }> {
  const client = new DWClient({
    clientId: options.clientId,
    clientSecret: options.clientSecret,
  });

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

    // Only handle 1:1 private text messages ("1" = single chat, "2" = group chat).
    if (data.conversationType !== "1" || data.msgtype !== "text") {
      return;
    }

    const content = data.text?.content?.trim();
    const webhook = data.sessionWebhook;
    const userId = data.senderStaffId ?? data.senderId;

    if (!content || !webhook || !userId) {
      return;
    }

    const sessionId = `dingtalk-c2c-${userId}`;
    console.log(`[DingTalk C2C] ${data.senderNick ?? userId}: ${content}`);

    try {
      const reply = await options.agent.ask(sessionId, content, {
        systemPromptFile: options.systemPromptFile,
        onProgress: (text) => replyViaWebhook(webhook, text),
      });
      await replyViaWebhook(webhook, reply);
    } catch (err) {
      console.error(`[DingTalk C2C] agent bridge error for ${userId}:`, err);
      try {
        await replyViaWebhook(webhook, "抱歉，处理消息时出错了，请稍后再试。");
      } catch (replyErr) {
        console.error("[DingTalk C2C] failed to send error reply:", replyErr);
      }
    }
  });

  await client.connect();
  console.log("DingTalk Bot started (Stream C2C -> agent bridge).");

  return {
    stop: () => client.disconnect(),
  };
}
