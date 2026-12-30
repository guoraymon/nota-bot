import { describe, expect, test } from "bun:test";
import { createDingTalkOpenApiClient, isDingTalkRateLimitResponse } from "./dingtalk-api";

const SILENT_LOGGER = { warn: () => {} };

const QPS_LIMIT_BODY = JSON.stringify({
  code: "Forbidden.AccessDenied.QpsLimitForApi",
  requestid: "01A2C476-1558-70E0-BE86-D41F0F948DAC",
  message: "当前所有钉钉应用调用该接口次数过多，超出了该接口承受的最大qps",
});

function tokenResponse(): Response {
  return new Response(JSON.stringify({ accessToken: "tok_123", expireIn: 7200 }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("isDingTalkRateLimitResponse", () => {
  test("detects 403 QPS limit codes and 429 status", () => {
    expect(isDingTalkRateLimitResponse(403, QPS_LIMIT_BODY)).toBe(true);
    expect(
      isDingTalkRateLimitResponse(403, JSON.stringify({ code: "Forbidden.AccessDenied.QpsLimitForApp" }))
    ).toBe(true);
    expect(isDingTalkRateLimitResponse(429, "Too Many Requests")).toBe(true);
  });

  test("ignores non-QPS 403 and other error statuses", () => {
    expect(
      isDingTalkRateLimitResponse(403, JSON.stringify({ code: "Forbidden.AccessDenied.InvalidApp" }))
    ).toBe(false);
    expect(isDingTalkRateLimitResponse(500, QPS_LIMIT_BODY)).toBe(false);
  });
});

describe("createDingTalkOpenApiClient retry", () => {
  test("retries on 403 QpsLimitForApi and succeeds on a later attempt", async () => {
    let sendCalls = 0;
    const sleeps: number[] = [];

    const client = createDingTalkOpenApiClient("id", "secret", {
      retryDelaysMs: [1500, 3000],
      logger: SILENT_LOGGER,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("/oauth2/accessToken")) {
          return tokenResponse();
        }
        sendCalls++;
        if (sendCalls < 3) {
          return new Response(QPS_LIMIT_BODY, { status: 403 });
        }
        return new Response("{}", { status: 200 });
      },
    });

    await client.sendMessage({
      robotCode: "rb",
      isGroup: false,
      userId: "u1",
      content: "hello",
    });

    expect(sendCalls).toBe(3);
    expect(sleeps).toEqual([1500, 3000]);
  });

  test("throws after exhausting retryDelaysMs", async () => {
    let sendCalls = 0;
    const sleeps: number[] = [];

    const client = createDingTalkOpenApiClient("id", "secret", {
      retryDelaysMs: [100, 200],
      logger: SILENT_LOGGER,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("/oauth2/accessToken")) {
          return tokenResponse();
        }
        sendCalls++;
        return new Response(QPS_LIMIT_BODY, { status: 403 });
      },
    });

    await expect(
      client.sendMessage({
        robotCode: "rb",
        isGroup: false,
        userId: "u1",
        content: "hello",
      })
    ).rejects.toThrow("QpsLimitForApi");

    expect(sendCalls).toBe(3);
    expect(sleeps).toEqual([100, 200]);
  });

  test("does not retry non-rate-limit 403 errors", async () => {
    let sendCalls = 0;
    const sleeps: number[] = [];

    const client = createDingTalkOpenApiClient("id", "secret", {
      retryDelaysMs: [100, 200],
      logger: SILENT_LOGGER,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("/oauth2/accessToken")) {
          return tokenResponse();
        }
        sendCalls++;
        return new Response(JSON.stringify({ code: "Forbidden.AccessDenied.InvalidApp" }), {
          status: 403,
        });
      },
    });

    await expect(
      client.sendMessage({
        robotCode: "rb",
        isGroup: false,
        userId: "u1",
        content: "hello",
      })
    ).rejects.toThrow("InvalidApp");

    expect(sendCalls).toBe(1);
    expect(sleeps).toEqual([]);
  });
});
