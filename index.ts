import { QQBot } from "@tencent-connect/qqbot-nodejs";
import { startDingTalkBot } from "./src/dingtalk";
import { PiBridge } from "./src/pi-bridge";

const qqAppId = process.env.QQBOT_APP_ID;
const qqAppSecret = process.env.QQBOT_APP_SECRET;
const dingtalkClientId = process.env.DINGTALK_CLIENT_ID;
const dingtalkClientSecret = process.env.DINGTALK_CLIENT_SECRET;

const enableQQ = Boolean(qqAppId && qqAppSecret);
const enableDingTalk = Boolean(dingtalkClientId && dingtalkClientSecret);

if (!enableQQ && !enableDingTalk) {
  console.error(
    "No bot credentials configured. Set QQBOT_APP_ID/QQBOT_APP_SECRET and/or DINGTALK_CLIENT_ID/DINGTALK_CLIENT_SECRET."
  );
  process.exit(1);
}

const pi = new PiBridge({
  bin: process.env.PI_BIN,
  cwd: process.env.PI_CWD,
  model: process.env.PI_MODEL,
  sessionDir: process.env.PI_SESSION_DIR,
  timeoutMs: process.env.PI_TIMEOUT_MS ? Number(process.env.PI_TIMEOUT_MS) : undefined,
});

const stoppers: Array<() => void | Promise<void>> = [];

if (enableQQ) {
  const bot = new QQBot({
    appId: qqAppId!,
    appSecret: qqAppSecret!,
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
    console.log(`[QQ C2C] ${msg.author.id}: ${content}`);

    try {
      const reply = await pi.ask(sessionId, content);
      await bot.sendText(msg.replyTarget, reply);
    } catch (err) {
      console.error(`[QQ C2C] pi bridge error for ${msg.author.id}:`, err);
      await bot.sendText(msg.replyTarget, "抱歉，处理消息时出错了，请稍后再试。");
    }
  });

  await bot.start();
  stoppers.push(() => bot.stop());
  console.log("QQ Bot started (C2C -> pi CLI bridge).");
}

if (enableDingTalk) {
  const dingtalk = await startDingTalkBot({
    clientId: dingtalkClientId!,
    clientSecret: dingtalkClientSecret!,
    pi,
  });
  stoppers.push(() => dingtalk.stop());
}

const shutdown = async () => {
  console.log("Shutting down bots...");
  await Promise.allSettled(stoppers.map((stop) => stop()));
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
