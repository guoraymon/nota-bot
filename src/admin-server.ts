import type { HistoryChannel, HistorySource, SessionHistoryReader } from "./session-history";

export interface AdminServerOptions {
  reader: SessionHistoryReader;
  host?: string;
  port?: number;
  token?: string;
  renderUi?: () => string;
}

const VALID_SOURCES = new Set<HistorySource>(["pi", "claude"]);
const VALID_CHANNELS = new Set<HistoryChannel>(["qq", "dingtalk", "task", "other"]);

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function defaultPlaceholderUi(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>nota-bot 管理后台</title>
</head>
<body>
  <h1>nota-bot 管理后台 API 已就绪</h1>
  <p>可用接口：<code>/api/stats</code>、<code>/api/sessions</code>、<code>/api/sessions/:source/:id</code></p>
</body>
</html>`;
}

export class AdminServer {
  private readonly reader: SessionHistoryReader;
  private readonly host: string;
  private readonly port: number;
  private readonly token: string;
  private readonly renderUi: () => string;
  private server?: ReturnType<typeof Bun.serve>;

  constructor(options: AdminServerOptions) {
    this.reader = options.reader;
    this.host = options.host || "127.0.0.1";
    this.port = options.port ?? 3789;
    this.token = (options.token ?? "").trim();
    this.renderUi = options.renderUi ?? defaultPlaceholderUi;
  }

  start(): { url: string; port: number } {
    if (this.server) {
      return { url: `http://${this.host}:${this.server.port}`, port: this.server.port! };
    }

    this.server = Bun.serve({
      hostname: this.host,
      port: this.port,
      fetch: (req) => this.handleRequest(req),
    });

    const actualPort = this.server.port!;
    return {
      url: `http://${this.host}:${actualPort}`,
      port: actualPort,
    };
  }

  stop(): void {
    if (this.server) {
      this.server.stop(true);
      this.server = undefined;
    }
  }

  private isAuthorized(req: Request, url: URL): boolean {
    if (!this.token) return true;
    const authHeader = req.headers.get("authorization");
    if (authHeader === `Bearer ${this.token}`) {
      return true;
    }
    const queryToken = url.searchParams.get("token");
    return queryToken === this.token;
  }

  private handleRequest(req: Request): Response {
    const url = new URL(req.url);
    const pathname = url.pathname;

    if (req.method !== "GET") {
      return jsonResponse({ error: "Method Not Allowed" }, 405);
    }

    // Serve UI shell without auth so the frontend can prompt for token if needed.
    if (pathname === "/" || pathname === "/index.html") {
      return new Response(this.renderUi(), {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    if (!pathname.startsWith("/api/")) {
      return jsonResponse({ error: "Not Found" }, 404);
    }

    if (!this.isAuthorized(req, url)) {
      return jsonResponse({ error: "Unauthorized" }, 401);
    }

    if (pathname === "/api/stats") {
      return jsonResponse(this.reader.getStats());
    }

    if (pathname === "/api/sessions") {
      const sourceParam = url.searchParams.get("source") ?? undefined;
      const channelParam = url.searchParams.get("channel") ?? undefined;
      const q = url.searchParams.get("q") ?? undefined;
      const limitParam = url.searchParams.get("limit");
      const offsetParam = url.searchParams.get("offset");

      if (sourceParam && !VALID_SOURCES.has(sourceParam as HistorySource)) {
        return jsonResponse({ error: `Invalid source: ${sourceParam}` }, 400);
      }
      if (channelParam && !VALID_CHANNELS.has(channelParam as HistoryChannel)) {
        return jsonResponse({ error: `Invalid channel: ${channelParam}` }, 400);
      }

      const limit = limitParam !== null ? Number(limitParam) : undefined;
      const offset = offsetParam !== null ? Number(offsetParam) : undefined;
      if ((limit !== undefined && !Number.isFinite(limit)) || (offset !== undefined && !Number.isFinite(offset))) {
        return jsonResponse({ error: "Invalid limit or offset" }, 400);
      }

      const result = this.reader.listSessions({
        source: sourceParam as HistorySource | undefined,
        channel: channelParam as HistoryChannel | undefined,
        q,
        limit,
        offset,
      });
      return jsonResponse(result);
    }

    const detailMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/([^/]+)$/);
    if (detailMatch) {
      const source = decodeURIComponent(detailMatch[1]!);
      const id = decodeURIComponent(detailMatch[2]!);
      if (!VALID_SOURCES.has(source as HistorySource)) {
        return jsonResponse({ error: `Invalid source: ${source}` }, 400);
      }
      const detail = this.reader.getSession(source as HistorySource, id);
      if (!detail) {
        return jsonResponse({ error: "Session not found" }, 404);
      }
      return jsonResponse(detail);
    }

    return jsonResponse({ error: "Not Found" }, 404);
  }
}
