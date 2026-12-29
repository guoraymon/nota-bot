import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { McpToolDefinition } from "./mcp/host-tool-server";

export const DEFAULT_CHANGELOG_PATH = resolve("CHANGELOG.md");

const EMPTY_CHANGELOG_MESSAGE = "当前还没有可查阅的更新日志。";
const MAX_CHANGELOG_CHARS = 20_000;

export interface ChangelogToolOptions {
  readonly filePath?: string;
}

function truncateChangelog(text: string): string {
  if (text.length <= MAX_CHANGELOG_CHARS) {
    return text;
  }
  return `${text.slice(0, MAX_CHANGELOG_CHARS).trimEnd()}\n\n（更新日志较长，已截断显示；如需查看更早更新可传较小的 limit 或直接查阅 CHANGELOG.md）`;
}

export function readChangelog(filePath = DEFAULT_CHANGELOG_PATH, limit?: number): string {
  if (!existsSync(filePath)) {
    return EMPTY_CHANGELOG_MESSAGE;
  }

  const normalized = readFileSync(filePath, "utf8").replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    return EMPTY_CHANGELOG_MESSAGE;
  }

  const lines = normalized.split("\n");
  const preambleLines: string[] = [];
  const sections: string[][] = [];
  let currentSection: string[] | undefined;

  for (const line of lines) {
    if (line.startsWith("## ")) {
      currentSection = [line];
      sections.push(currentSection);
    } else if (currentSection) {
      currentSection.push(line);
    } else {
      preambleLines.push(line);
    }
  }

  if (typeof limit === "number" && Number.isFinite(limit) && limit > 0) {
    const count = Math.max(1, Math.min(50, Math.floor(limit)));
    if (sections.length > count) {
      const preamble = preambleLines.join("\n").trim();
      const selected = sections
        .slice(0, count)
        .map((section) => section.join("\n").trim())
        .filter(Boolean);
      const body = preamble ? `${preamble}\n\n${selected.join("\n\n")}` : selected.join("\n\n");
      const footer = `\n\n（以上为最近 ${count} 期更新，共 ${sections.length} 期；如需查看更早更新可不传 limit 或调大 limit）`;
      return truncateChangelog(`${body}${footer}`);
    }
  }

  return truncateChangelog(normalized);
}

export function createChangelogTool(options: ChangelogToolOptions = {}): McpToolDefinition {
  const filePath = options.filePath ?? DEFAULT_CHANGELOG_PATH;

  return {
    name: "get_changelog",
    scopes: ["chat"],
    annotations: { readOnlyHint: true },
    description:
      "Read the user-facing feature changelog (CHANGELOG.md) to answer questions about what new features, capabilities, or experience improvements the bot has. Call this when the user asks what's new, what changed recently, or what features are available.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description:
            "Optional maximum number of most recent date sections (## YYYY-MM-DD) to return. Omit to read the full changelog.",
        },
      },
      additionalProperties: false,
    },
    handler: (args) => {
      const limit = typeof args.limit === "number" ? args.limit : undefined;
      return readChangelog(filePath, limit);
    },
  };
}
