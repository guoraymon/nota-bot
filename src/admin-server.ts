import { renderAdminUi } from "./admin-ui";
import { formatDeliveryTargetSummary } from "./delivery";
import type { Scheduler } from "./scheduler/scheduler";
import type { ScheduleStore } from "./scheduler/store";
import type { HistoryChannel, HistorySource, SessionHistoryReader } from "./session-history";

export interface AdminServerOptions {
  reader: SessionHistoryReader;
  scheduler?: Scheduler;
  scheduleStore?: ScheduleStore;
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

export class AdminServer {
  private readonly reader: SessionHistoryReader;
  private readonly scheduler?: Scheduler;
  private readonly scheduleStore?: ScheduleStore;
  private readonly host: string;
  private readonly port: number;
  private readonly token: string;
  private readonly renderUi: () => string;
  private server?: ReturnType<typeof Bun.serve>;

  constructor(options: AdminServerOptions) {
    this.reader = options.reader;
    this.scheduler = options.scheduler;
    this.scheduleStore = options.scheduleStore;
    this.host = options.host || "127.0.0.1";
    this.port = options.port ?? 3789;
    this.token = (options.token ?? "").trim();
    this.renderUi = options.renderUi ?? renderAdminUi;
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

    // Serve UI shell without auth so the frontend can prompt for token if needed.
    if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      return new Response(this.renderUi(), {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    if (!pathname.startsWith("/api/")) {
      return req.method === "GET"
        ? jsonResponse({ error: "Not Found" }, 404)
        : jsonResponse({ error: "Method Not Allowed" }, 405);
    }

    if (!this.isAuthorized(req, url)) {
      return jsonResponse({ error: "Unauthorized" }, 401);
    }

    // Scheduled jobs endpoints
    if (pathname === "/api/schedules" || pathname.startsWith("/api/schedules/")) {
      return this.handleScheduleRequest(req, url, pathname);
    }

    if (req.method !== "GET") {
      return jsonResponse({ error: "Method Not Allowed" }, 405);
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

  private handleScheduleRequest(req: Request, url: URL, pathname: string): Response {
    if (!this.scheduleStore || !this.scheduler) {
      return jsonResponse({ error: "Scheduler not enabled" }, 404);
    }

    if (pathname === "/api/schedules") {
      if (req.method !== "GET") {
        return jsonResponse({ error: "Method Not Allowed" }, 405);
      }
      const jobs = this.scheduleStore.listJobs().map((job) => ({
        id: job.id,
        name: job.name,
        source: job.source,
        taskType: job.taskType,
        sessionId: job.sessionId,
        schedule: job.schedule,
        timeoutMs: job.timeoutMs,
        state: job.state,
        disabledReason: job.disabledReason,
        nextRunAt: job.nextRunAt,
        lastRunAt: job.lastRunAt,
        lastStatus: job.lastStatus,
        lastResultSummary: job.lastResultSummary,
        consecutiveFailures: job.consecutiveFailures,
        targets: job.targets.map(formatDeliveryTargetSummary),
        taskConfig: job.taskConfig,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
      }));
      return jsonResponse({ jobs });
    }

    const runsMatch = pathname.match(/^\/api\/schedules\/([^/]+)\/runs$/);
    if (runsMatch) {
      if (req.method !== "GET") {
        return jsonResponse({ error: "Method Not Allowed" }, 405);
      }
      const id = decodeURIComponent(runsMatch[1]!);
      if (!this.scheduleStore.getJob(id)) {
        return jsonResponse({ error: "Job not found" }, 404);
      }
      const limitParam = url.searchParams.get("limit");
      const limit = limitParam !== null && Number.isFinite(Number(limitParam)) ? Math.min(100, Math.max(1, Number(limitParam))) : 30;
      return jsonResponse({ runs: this.scheduleStore.listRuns(id, limit) });
    }

    const actionMatch = pathname.match(/^\/api\/schedules\/([^/]+)\/(pause|resume|run)$/);
    if (actionMatch) {
      if (req.method !== "POST") {
        return jsonResponse({ error: "Method Not Allowed" }, 405);
      }
      const id = decodeURIComponent(actionMatch[1]!);
      const action = actionMatch[2]!;
      try {
        if (action === "pause") {
          const job = this.scheduler.pauseJob(id);
          return jsonResponse({ ok: true, job });
        }
        if (action === "resume") {
          const job = this.scheduler.resumeJob(id);
          return jsonResponse({ ok: true, job });
        }
        if (!this.scheduleStore.getJob(id)) {
          return jsonResponse({ error: "Job not found" }, 404);
        }
        void this.scheduler.runNow(id).catch((err) => {
          console.error(`[AdminServer] manual run failed for ${id}:`, err);
        });
        return jsonResponse({ ok: true, started: true });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: msg }, msg.includes("not found") ? 404 : 400);
      }
    }

    const deleteMatch = pathname.match(/^\/api\/schedules\/([^/]+)$/);
    if (deleteMatch) {
      if (req.method !== "DELETE") {
        return jsonResponse({ error: "Method Not Allowed" }, 405);
      }
      const id = decodeURIComponent(deleteMatch[1]!);
      const job = this.scheduleStore.getJob(id);
      if (!job) {
        return jsonResponse({ error: "Job not found" }, 404);
      }
      this.scheduler.deleteJob(id);
      return jsonResponse({ ok: true, source: job.source });
    }

    return jsonResponse({ error: "Not Found" }, 404);
  }
}
