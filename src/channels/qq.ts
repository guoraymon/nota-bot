import { QQBot } from "@tencent-connect/qqbot-nodejs";
import type { AgentBridge } from "../agent-bridge";
import type { ChannelConfig } from "../config";
import type { DeliveryTarget } from "../scheduler/types";

export interface QQChannelOptions {
  channel: ChannelConfig;
  label: string;
  agent: AgentBridge;
  systemPromptFile?: string;
  ownerIds?: readonly string[];
}

export interface QQChannelHandle {
  stop: () => void | Promise<void>;
  sendProactive: (
    target: Extract<DeliveryTarget, { channel: "qq" }>,
    content: string
  ) => Promise<void>;
}

export async function startQQChannel(options: QQChannelOptions): Promise<QQChannelHandle> {
  const { channel, label, agent, systemPromptFile } = options;
  const ownerSet = new Set((options.ownerIds ?? []).map((id) => id.trim()).filter(Boolean));
  const bot = new QQBot({
    appId: channel.id,
    appSecret: channel.secret,
    logger: console,
  });

  bot.on("message", async (_ctx, msg) => {
    if (msg.replyTarget.scope !== "c2c") {
      return;
    }

    const content = msg.content.trim();
    if (!content) {
      return;
    }

    const sessionId = `qq-c2c-${msg.author.id}`;
    console.log(`[${label}] ${msg.author.id}: ${content}`);

    try {
      const reply = await agent.ask(sessionId, content, {
        systemPromptFile,
        onProgress: async (text) => {
          await bot.sendText(msg.replyTarget, text);
        },
        actor: {
          channel: "qq",
          isGroup: false,
          userId: msg.author.id,
          isOwner: ownerSet.has(msg.author.id),
          deliveryTarget: {
            channel: "qq",
            channelKey: label,
            isGroup: false,
            targetId: msg.author.id,
            systemPromptFile,
          },
        },
      });
      await bot.sendText(msg.replyTarget, reply);
    } catch (err) {
      console.error(`[${label}] agent bridge error for ${msg.author.id}:`, err);
      await bot.sendText(msg.replyTarget, "抱歉，处理消息时出错了，请稍后再试。");
    }
  });

  await bot.start();
  console.log(`[${label}] QQ channel started (C2C -> agent bridge).`);
  return {
    stop: () => bot.stop(),
    sendProactive: async (target, content) => {
      await bot.sendText({ scope: "c2c", targetId: target.targetId }, content);
    },
  };
}
