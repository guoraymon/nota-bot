import { QQBot } from "@tencent-connect/qqbot-nodejs";

const appId = process.env.QQBOT_APP_ID;
const appSecret = process.env.QQBOT_APP_SECRET;
const replyText = process.env.QQBOT_REPLY_TEXT ?? "收到！";

if (!appId || !appSecret) {
  console.error("Missing QQBOT_APP_ID or QQBOT_APP_SECRET in environment.");
  process.exit(1);
}

const bot = new QQBot({
  appId,
  appSecret,
  logger: console,
});

bot.on("message", async (_ctx, msg) => {
  if (msg.replyTarget.scope !== "c2c") {
    return;
  }

  console.log(`[C2C] ${msg.author.id}: ${msg.content}`);
  await bot.sendText(msg.replyTarget, replyText);
});

const shutdown = async () => {
  console.log("Shutting down QQ Bot...");
  await bot.stop();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await bot.start();
console.log("QQ Bot started (C2C private chat MVP).");
