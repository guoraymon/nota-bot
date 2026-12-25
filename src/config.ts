import type { ScopedWorkspace } from "./mcp/scoped-fs";
import type { PiBridgeOptions } from "./pi-bridge";
import type { SafetyConfig } from "./safety";

export type ChannelType = "qq" | "dingtalk";

export interface ChannelConfig {
  type: ChannelType;
  id: string;
  secret: string;
  enabled: boolean;
  name?: string;
  persona?: string;
}

export interface AppConfig {
  persona?: string;
  contextFiles?: string[];
  channels: ChannelConfig[];
  pi?: Omit<PiBridgeOptions, "safety" | "mcpServer" | "workspacePrompt" | "contextFiles">;
  safety?: SafetyConfig;
  workspaces?: ScopedWorkspace[];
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
    };
  });

  return {
    persona: raw.persona,
    contextFiles: raw.contextFiles,
    channels,
    pi: raw.pi,
    safety: raw.safety,
    workspaces: raw.workspaces,
  };
}
