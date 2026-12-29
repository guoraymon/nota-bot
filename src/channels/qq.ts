import { QQBot } from "@tencent-connect/qqbot-nodejs";
import type { AgentBridge } from "../agent-bridge";
import type { ChannelConfig } from "../config";
import { MessageBatcher } from "../message-batcher";
import type { DeliveryTarget } from "../scheduler/types";

const QQ_COMMANDS = new Set(["/reset", "/new", "/cancel", "/stop"]);

export interface QQChannelOptions {
  channel: ChannelConfig;
  label: string;
  agent: AgentBridge;
  systemPromptFile?: string;
  ownerIds?: readonly string[];
  debounceMs?: number;
}

export interface QQChannelHandle {
  stop: () => void | Promise<void>;
  sendProactive: (
    target: Extract<DeliveryTarget, { channel: "qq" }>,
    content: string
  ) => Promise<void>;
}

interface PendingQQItem {
  content: string;
  authorId: string;
  replyTarget: { scope: "c2c"; targetId: string };
}

export async function startQQChannel(options: QQChannelOptions): Promise<QQChannelHandle> {
  const { channel, label, agent, systemPromptFile } = options;
  const ownerSet = new Set((options.ownerIds ?? []).map((id) => id.trim()).filter(Boolean));
  const bot = new QQBot({
    appId: channel.id,
    appSecret: channel.secret,
    logger: console,
  });

  const dispatch = async (
    sessionId: string,
    authorId: string,
    content: string,
    replyTarget: { scope: "c2c"; targetId: string },
    batchCount = 1
  ) => {
    console.log(
      `[${label}] ${authorId}: ${content}${batchCount > 1 ? ` [merged ${batchCount} msg(s)]` : ""}`
    );
    try {
      const reply = await agent.ask(sessionId, content, {
        systemPromptFile,
        onProgress: async (text) => {
          await bot.sendText(replyTarget, text);
        },
        actor: {
          channel: "qq",
          isGroup: false,
          userId: authorId,
          isOwner: ownerSet.has(authorId),
          deliveryTarget: {
            channel: "qq",
            channelKey: label,
            isGroup: false,
            targetId: authorId,
            systemPromptFile,
          },
        },
      });
      await bot.sendText(replyTarget, reply);
    } catch (err) {
      console.error(`[${label}] agent bridge error for ${authorId}:`, err);
      await bot.sendText(replyTarget, "抱歉，处理消息时出错了，请稍后再试。");
    }
  };

  const batcher = new MessageBatcher<PendingQQItem>({
    debounceMs: options.debounceMs ?? 1500,
    onFlush: async (_key, items) => {
      const latest = items[items.length - 1]!;
      const mergedContent = items.map((i) => i.content).join("\n");
      const sessionId = `qq-c2c-${latest.authorId}`;
      await dispatch(sessionId, latest.authorId, mergedContent, latest.replyTarget, items.length);
    },
    onError: (key, err) => {
      console.error(`[${label}] batch flush error for ${key}:`, err);
    },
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
    const batchKey = `${sessionId}::${msg.author.id}`;
    const replyTarget = { scope: "c2c" as const, targetId: msg.replyTarget.targetId };
    if (QQ_COMMANDS.has(content)) {
      batcher.cancel(batchKey);
      await dispatch(sessionId, msg.author.id, content, replyTarget, 1);
      return;
    }

    batcher.push(batchKey, {
      content,
      authorId: msg.author.id,
      replyTarget,
    });
  });

  await bot.start();
  console.log(`[${label}] QQ channel started (C2C -> agent bridge).`);
  return {
    stop: () => {
      batcher.stop();
      return bot.stop();
    },
    sendProactive: async (target, content) => {
      await bot.sendText({ scope: "c2c", targetId: target.targetId }, content);
    },
  };
}
