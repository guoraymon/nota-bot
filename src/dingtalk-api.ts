import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { extractTitle, hasMarkdown, normalizeDingTalkMarkdown } from "./dingtalk-format";
import { MEDIA_DIR, saveNormalizedImage } from "./image-normalize";
import type { VideoCache } from "./video-cache";
import {
  MAX_VIDEO_BYTES,
  saveNormalizedVideo,
  VIDEO_FETCH_TIMEOUT_MS,
  VideoLimitError,
  type NormalizedVideoResult,
} from "./video-normalize";

export { MEDIA_DIR } from "./image-normalize";

const DEFAULT_RATE_LIMIT_RETRY_DELAYS_MS = [1500, 3000, 5000] as const;

export interface DingTalkOpenApiClientOptions {
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
  retryDelaysMs?: readonly number[];
  logger?: Pick<Console, "warn">;
  mediaDir?: string;
}

export function isDingTalkRateLimitResponse(status: number, bodyText: string): boolean {
  if (status === 429) return true;
  if (status !== 403) return false;
  try {
    const parsed = JSON.parse(bodyText) as { code?: unknown };
    if (typeof parsed.code === "string" && parsed.code.includes("QpsLimit")) {
      return true;
    }
  } catch {
    // ignore invalid JSON and fall back to substring match
  }
  return bodyText.includes("QpsLimit");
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

export function createDingTalkOpenApiClient(
  clientId: string,
  clientSecret: string,
  options: DingTalkOpenApiClientOptions = {}
) {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RATE_LIMIT_RETRY_DELAYS_MS;
  const logger = options.logger ?? console;

  let cachedToken: { token: string; expiresAt: number } | undefined;
  const mediaIdCache = new Map<string, { mediaId: string; expiresAt: number }>();

  async function getAccessToken(): Promise<string> {
    if (cachedToken && Date.now() < cachedToken.expiresAt) {
      return cachedToken.token;
    }
    const res = await fetchFn("https://api.dingtalk.com/v1.0/oauth2/accessToken", {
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

    for (let attempt = 0; ; attempt++) {
      const accessToken = await getAccessToken();
      const res = await fetchFn(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-acs-dingtalk-access-token": accessToken,
        },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        return;
      }
      const errText = await res.text();
      const delayMs = retryDelaysMs[attempt];
      if (delayMs !== undefined && isDingTalkRateLimitResponse(res.status, errText)) {
        logger.warn(
          `[DingTalk] ${params.actionLabel} rate-limited (${res.status}), retrying in ${delayMs}ms (attempt ${attempt + 1}/${retryDelaysMs.length})`
        );
        await sleep(delayMs);
        continue;
      }
      throw new Error(`DingTalk ${params.actionLabel} failed (${res.status}): ${errText}`);
    }
  }

  async function fetchDownloadUrl(downloadCode: string, robotCode: string): Promise<string> {
    const accessToken = await getAccessToken();
    const metaRes = await fetchFn("https://api.dingtalk.com/v1.0/robot/messageFiles/download", {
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
    return meta.downloadUrl;
  }

  async function downloadImage(downloadCode: string, robotCode: string): Promise<string> {
    const downloadUrl = await fetchDownloadUrl(downloadCode, robotCode);
    const fileRes = await fetchFn(downloadUrl);
    if (!fileRes.ok) {
      throw new Error(`DingTalk image fetch failed (${fileRes.status})`);
    }
    const bytes = new Uint8Array(await fileRes.arrayBuffer());
    return saveNormalizedImage(bytes, {
      contentType: fileRes.headers.get("content-type"),
      url: downloadUrl,
      dir: options.mediaDir,
      sourceLabel: "DingTalk",
    });
  }

  async function downloadVideo(
    downloadCode: string,
    robotCode: string,
    cacheCtx?: { videoCache?: VideoCache; sessionId?: string }
  ): Promise<NormalizedVideoResult> {
    const downloadUrl = await fetchDownloadUrl(downloadCode, robotCode);
    const fileRes = await fetchFn(downloadUrl, {
      signal: AbortSignal.timeout(VIDEO_FETCH_TIMEOUT_MS),
    });
    if (!fileRes.ok) {
      throw new Error(`DingTalk video fetch failed (${fileRes.status})`);
    }
    const contentLength = Number(fileRes.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_VIDEO_BYTES) {
      const mb = (contentLength / (1024 * 1024)).toFixed(1);
      const limitMb = Math.round(MAX_VIDEO_BYTES / (1024 * 1024));
      throw new VideoLimitError(
        "size",
        `视频体积过大（${mb}MB），当前仅支持 ${limitMb}MB 以内的短视频。`
      );
    }
    const bytes = new Uint8Array(await fileRes.arrayBuffer());
    return saveNormalizedVideo(bytes, {
      contentType: fileRes.headers.get("content-type"),
      url: downloadUrl,
      dir: options.mediaDir,
      sourceLabel: "DingTalk",
      videoCache: cacheCtx?.videoCache,
      sessionId: cacheCtx?.sessionId,
    });
  }

  async function uploadImage(filePath: string): Promise<string> {
    const cached = mediaIdCache.get(filePath);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.mediaId;
    }

    const accessToken = await getAccessToken();
    const form = new FormData();
    form.append("media", Bun.file(filePath));
    const res = await fetchFn(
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

  return { downloadImage, downloadVideo, sendImage, sendMessage };
}
