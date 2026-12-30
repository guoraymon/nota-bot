import type { ClaudeBridgeOptions } from "./claude-bridge";
import type { PiBridgeOptions } from "./pi-bridge";
import type { SafetyConfig } from "./safety";
import type { ConfigScheduledJobSpec } from "./scheduler/types";

export type AgentType = "pi" | "claude";
export type ChannelType = "qq" | "dingtalk";

export interface ChannelConfig {
  type: ChannelType;
  id: string;
  secret: string;
  enabled: boolean;
  name?: string;
  persona?: string;
  triggerNames?: string[];
}

export interface AdminConfig {
  enabled: boolean;
  host?: string;
  port?: number;
  token?: string;
}

export interface OwnersConfig {
  dingtalk?: string[];
  qq?: string[];
}

export interface WebConfig {
  enabled?: boolean;
  model?: string;
  timeoutMs?: number;
  maxTurns?: number;
  maxBudgetUsd?: number;
  creationNotice?: string;
}

export interface AppConfig {
  agent: AgentType;
  taskAgent?: AgentType;
  persona?: string;
  contextFiles?: string[];
  channels: ChannelConfig[];
  owners?: OwnersConfig;
  pi?: Omit<PiBridgeOptions, "safety" | "mcpServer" | "workspacePrompt" | "contextFiles">;
  claude?: Omit<ClaudeBridgeOptions, "safety" | "contextFiles" | "allowedPaths" | "workspacePrompt"> & {
    creationNotice?: string;
  };
  web?: WebConfig;
  safety?: SafetyConfig;
  allowedPaths?: string[];
  admin?: AdminConfig;
  schedules?: ConfigScheduledJobSpec[];
}

function normalizeStringList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cleaned = raw
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
  return cleaned.length > 0 ? Array.from(new Set(cleaned)) : [];
}

export async function loadConfig(configPath = process.env.CONFIG_PATH ?? "./config.json"): Promise<AppConfig> {
  const file = Bun.file(configPath);
  if (!(await file.exists())) {
    throw new Error(`Config file not found: ${configPath} (copy config.example.json to config.json)`);
  }

  const raw = (await file.json()) as Partial<AppConfig>;
  if (!Array.isArray(raw.channels)) {
    throw new Error(`Invalid config in ${configPath}: "channels" must be an array`);
  }

  const channels: ChannelConfig[] = raw.channels.map((item, idx) => {
    if (item.type !== "qq" && item.type !== "dingtalk") {
      throw new Error(`Invalid channels[${idx}].type: expected "qq" or "dingtalk"`);
    }
    if (!item.id || !item.secret) {
      throw new Error(`Invalid channels[${idx}]: "id" and "secret" are required`);
    }
    return {
      type: item.type,
      id: item.id,
      secret: item.secret,
      enabled: Boolean(item.enabled),
      name: item.name,
      persona: item.persona,
      triggerNames: normalizeStringList(item.triggerNames),
    };
  });

  const agent = raw.agent ?? "pi";
  if (agent !== "pi" && agent !== "claude") {
    throw new Error(`Invalid config in ${configPath}: "agent" must be "pi" or "claude"`);
  }
  const taskAgent = raw.taskAgent;
  if (taskAgent !== undefined && taskAgent !== "pi" && taskAgent !== "claude") {
    throw new Error(`Invalid config in ${configPath}: "taskAgent" must be "pi" or "claude"`);
  }

  return {
    agent,
    taskAgent,
    persona: raw.persona,
    contextFiles: raw.contextFiles,
    channels,
    owners: raw.owners
      ? {
          dingtalk: normalizeStringList(raw.owners.dingtalk),
          qq: normalizeStringList(raw.owners.qq),
        }
      : undefined,
    pi: raw.pi,
    claude: raw.claude,
    web:
      raw.web && typeof raw.web === "object"
        ? {
            enabled: typeof raw.web.enabled === "boolean" ? raw.web.enabled : undefined,
            model:
              typeof raw.web.model === "string" && raw.web.model.trim()
                ? raw.web.model.trim()
                : undefined,
            timeoutMs: typeof raw.web.timeoutMs === "number" ? raw.web.timeoutMs : undefined,
            maxTurns: typeof raw.web.maxTurns === "number" ? raw.web.maxTurns : undefined,
            maxBudgetUsd:
              typeof raw.web.maxBudgetUsd === "number" ? raw.web.maxBudgetUsd : undefined,
            creationNotice:
              typeof raw.web.creationNotice === "string" && raw.web.creationNotice.trim()
                ? raw.web.creationNotice.trim()
                : undefined,
          }
        : undefined,
    safety: raw.safety,
    allowedPaths: raw.allowedPaths,
    admin: raw.admin
      ? {
          enabled: Boolean(raw.admin.enabled),
          host: raw.admin.host,
          port: raw.admin.port,
          token: raw.admin.token,
        }
      : undefined,
    schedules: Array.isArray(raw.schedules) ? raw.schedules : undefined,
  };
}
