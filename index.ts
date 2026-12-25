import { QQBot } from "@tencent-connect/qqbot-nodejs";
import { PiBridge } from "./src/pi-bridge";

const appId = process.env.QQBOT_APP_ID;
const appSecret = process.env.QQBOT_APP_SECRET;

if (!appId || !appSecret) {
  console.error("Missing QQBOT_APP_ID or QQBOT_APP_SECRET in environment.");
  process.exit(1);
}

const pi = new PiBridge({
  bin: process.env.PI_BIN,
  cwd: process.env.PI_CWD,
  model: process.env.PI_MODEL,
  sessionDir: process.env.PI_SESSION_DIR,
  timeoutMs: process.env.PI_TIMEOUT_MS ? Number(process.env.PI_TIMEOUT_MS) : undefined,
});

const bot = new QQBot({
  appId,
  appSecret,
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
  console.log(`[C2C] ${msg.author.id}: ${content}`);

  try {
    const reply = await pi.ask(sessionId, content);
    await bot.sendText(msg.replyTarget, reply);
  } catch (err) {
    console.error(`[C2C] pi bridge error for ${msg.author.id}:`, err);
    await bot.sendText(msg.replyTarget, "抱歉，处理消息时出错了，请稍后再试。");
  }
});

const shutdown = async () => {
  console.log("Shutting down QQ Bot...");
  await bot.stop();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await bot.start();
console.log("QQ Bot started (C2C -> pi CLI bridge).");
