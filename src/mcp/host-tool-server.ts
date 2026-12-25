import { randomUUID } from "node:crypto";

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
  handler: (args: Record<string, unknown>) => Promise<string> | string;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: {
    name?: string;
    arguments?: Record<string, unknown>;
  };
}

const MAX_BODY_BYTES = 65_536;

/**
 * Lightweight local MCP Streamable HTTP server (inspired by IRIS HostToolServer).
 * Listens on 127.0.0.1 with an ephemeral port and random Bearer token.
 */
export class HostToolServer {
  readonly token = randomUUID();
  private readonly tools = new Map<string, McpToolDefinition>();
  private server?: ReturnType<typeof Bun.serve>;

  constructor(tools: readonly McpToolDefinition[]) {
    for (const tool of tools) {
      this.tools.set(tool.name, tool);
    }
  }

  start(): { url: string; token: string } {
    if (this.server) {
      return { url: `http://127.0.0.1:${this.server.port}/mcp`, token: this.token };
    }

    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => this.handleRequest(req),
    });

    return {
      url: `http://127.0.0.1:${this.server.port}/mcp`,
      token: this.token,
    };
  }

  stop(): void {
    this.server?.stop(true);
    this.server = undefined;
  }

  private async handleRequest(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname !== "/mcp") {
      return new Response("Not Found", { status: 404 });
    }

    if (req.headers.get("authorization") !== `Bearer ${this.token}`) {
      return new Response("Unauthorized", { status: 401 });
    }

    if (req.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const rawBody = await req.text();
    if (Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) {
      return new Response("Payload Too Large", { status: 413 });
    }

    let wire: JsonRpcRequest;
    try {
      wire = JSON.parse(rawBody) as JsonRpcRequest;
    } catch {
      return Response.json(
        { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
        { status: 400 }
      );
    }

    // Notifications (no id) get 202 Accepted
    if (wire.id === undefined) {
      return new Response(null, { status: 202 });
    }

    try {
      const result = await this.dispatch(wire);
      return Response.json({ jsonrpc: "2.0", id: wire.id, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return Response.json({
        jsonrpc: "2.0",
        id: wire.id,
        error: { code: -32601, message },
      });
    }
  }

  private async dispatch(wire: JsonRpcRequest): Promise<Record<string, unknown>> {
    switch (wire.method) {
      case "initialize":
        return {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "nota-bot-host-tools", version: "0.1.0" },
        };

      case "ping":
        return {};

      case "tools/list":
        return {
          tools: Array.from(this.tools.values()).map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              openWorldHint: false,
              ...tool.annotations,
            },
          })),
        };

      case "tools/call": {
        const name = wire.params?.name;
        const tool = name ? this.tools.get(name) : undefined;
        if (!tool) {
          console.warn(`[MCP] unknown tool: ${name ?? "(empty)"}`);
          return {
            content: [{ type: "text", text: `Unknown tool: ${name ?? "(empty)"}` }],
            isError: true,
          };
        }
        try {
          console.log(`[MCP] tools/call ${name} ${JSON.stringify(wire.params?.arguments ?? {})}`);
          const text = await tool.handler(wire.params?.arguments ?? {});
          return { content: [{ type: "text", text }] };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.warn(`[MCP] tools/call ${name} failed: ${message}`);
          return {
            content: [{ type: "text", text: `Error: ${message}` }],
            isError: true,
          };
        }
      }

      default:
        throw new Error(`Method not found: ${wire.method ?? "(empty)"}`);
    }
  }
}
