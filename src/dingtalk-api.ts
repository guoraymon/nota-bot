import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractTitle, hasMarkdown, normalizeDingTalkMarkdown } from "./dingtalk-format";

export const MEDIA_DIR = join(tmpdir(), "nota-bot-media");

function extFromContentType(contentType: string | null): string {
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("jpeg") || ct.includes("jpg")) return ".jpg";
  if (ct.includes("webp")) return ".webp";
  if (ct.includes("gif")) return ".gif";
  return ".png";
}

export function cleanupStaleMedia(maxAgeMs = 24 * 60 * 60 * 1000, now = Date.now()): number {
  if (!existsSync(MEDIA_DIR)) return 0;
  let removed = 0;
  try {
    for (const entry of readdirSync(MEDIA_DIR)) {
      const fullPath = join(MEDIA_DIR, entry);
      try {
        const stat = statSync(fullPath);
        if (stat.isFile() && now - stat.mtimeMs > maxAgeMs) {
          rmSync(fullPath, { force: true });
          removed++;
        }
      } catch {
        // ignore per-file cleanup failures
      }
    }
  } catch {
    // ignore unreadable directory
  }
  return removed;
}

export function createDingTalkOpenApiClient(clientId: string, clientSecret: string) {
  let cachedToken: { token: string; expiresAt: number } | undefined;
  const mediaIdCache = new Map<string, { mediaId: string; expiresAt: number }>();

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

  async function postRobotMessage(params: {
    actionLabel: string;
    robotCode: string;
    isGroup: boolean;
    userId?: string;
    conversationId?: string;
    msgKey: string;
    msgParam: string;
  }): Promise<void> {
    const accessToken = await getAccessToken();
    const endpoint = params.isGroup
      ? "https://api.dingtalk.com/v1.0/robot/groupMessages/send"
      : "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend";
    const body = params.isGroup
      ? {
          robotCode: params.robotCode,
          openConversationId: params.conversationId,
          msgKey: params.msgKey,
          msgParam: params.msgParam,
        }
      : {
          robotCode: params.robotCode,
          userIds: [params.userId],
          msgKey: params.msgKey,
          msgParam: params.msgParam,
        };

    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-acs-dingtalk-access-token": accessToken,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`DingTalk ${params.actionLabel} failed (${res.status}): ${await res.text()}`);
    }
  }

  async function downloadImage(downloadCode: string, robotCode: string): Promise<string> {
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
  }

  async function uploadImage(filePath: string): Promise<string> {
    const cached = mediaIdCache.get(filePath);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.mediaId;
    }

    const accessToken = await getAccessToken();
    const form = new FormData();
    form.append("media", Bun.file(filePath));
    const res = await fetch(
      `https://oapi.dingtalk.com/media/upload?access_token=${encodeURIComponent(accessToken)}&type=image`,
      { method: "POST", body: form }
    );
    if (!res.ok) {
      throw new Error(`DingTalk media upload failed (${res.status}): ${await res.text()}`);
    }
    const json = (await res.json()) as { errcode?: number; errmsg?: string; media_id?: string };
    if (json.errcode && json.errcode !== 0) {
      throw new Error(`DingTalk media upload error (${json.errcode}): ${json.errmsg ?? "unknown"}`);
    }
    if (!json.media_id) {
      throw new Error("DingTalk media upload response missing media_id");
    }

    // DingTalk media_id is valid for 3 days; cache for 2 days.
    mediaIdCache.set(filePath, {
      mediaId: json.media_id,
      expiresAt: Date.now() + 48 * 60 * 60 * 1000,
    });
    return json.media_id;
  }

  async function sendImage(target: {
    robotCode: string;
    isGroup: boolean;
    userId: string;
    conversationId?: string;
    filePath: string;
  }): Promise<void> {
    const mediaId = await uploadImage(target.filePath);
    await postRobotMessage({
      actionLabel: "sendImage",
      robotCode: target.robotCode,
      isGroup: target.isGroup,
      userId: target.userId,
      conversationId: target.conversationId,
      msgKey: "sampleImageMsg",
      msgParam: JSON.stringify({ photoURL: mediaId }),
    });
  }

  async function sendMessage(target: {
    robotCode: string;
    isGroup: boolean;
    userId?: string;
    conversationId?: string;
    content: string;
  }): Promise<void> {
    const useMarkdown = hasMarkdown(target.content);
    await postRobotMessage({
      actionLabel: "sendMessage",
      robotCode: target.robotCode,
      isGroup: target.isGroup,
      userId: target.userId,
      conversationId: target.conversationId,
      msgKey: useMarkdown ? "sampleMarkdown" : "sampleText",
      msgParam: useMarkdown
        ? JSON.stringify({
            title: extractTitle(target.content),
            text: normalizeDingTalkMarkdown(target.content),
          })
        : JSON.stringify({ content: target.content }),
    });
  }

  return { downloadImage, sendImage, sendMessage };
}
