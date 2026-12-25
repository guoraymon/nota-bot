import { readdirSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type { McpToolDefinition } from "./host-tool-server";

export interface ScopedWorkspace {
  name: string;
  root: string;
  description?: string;
}

const IGNORED_DIRS = new Set([".git", "node_modules", ".svn", ".hg", "dist", "build", "target"]);
const SENSITIVE_BASENAMES = new Set(["config.json", ".env", "id_rsa", "id_ed25519"]);
const SENSITIVE_PATTERNS: readonly RegExp[] = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
  /^secret(s)?\.(json|ya?ml|toml|txt)$/i,
];

const MAX_LIST_ENTRIES = 200;
const MAX_FIND_RESULTS = 100;
const MAX_GREP_MATCHES = 50;
const MAX_READ_LINES = 250;
const MAX_FILE_BYTES = 1_000_000;

interface ResolvedWorkspace {
  name: string;
  rootReal: string;
  description?: string;
}

function isSensitiveSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  if (SENSITIVE_BASENAMES.has(lower)) {
    return true;
  }
  return SENSITIVE_PATTERNS.some((re) => re.test(segment));
}

function isInsideRoot(rootReal: string, targetReal: string): boolean {
  const rel = relative(rootReal, targetReal);
  if (rel === "") {
    return true;
  }
  return !rel.startsWith("..") && !isAbsolute(rel);
}

function checkSensitivePath(rootReal: string, targetReal: string): void {
  const rel = relative(rootReal, targetReal);
  if (!rel) {
    return;
  }
  for (const seg of rel.split(sep)) {
    if (seg === ".git" || isSensitiveSegment(seg)) {
      throw new Error(`Access denied for sensitive path: ${rel}`);
    }
  }
}

export class ScopedFsGuard {
  private readonly workspaces = new Map<string, ResolvedWorkspace>();

  constructor(workspaces: readonly ScopedWorkspace[]) {
    for (const ws of workspaces) {
      const rootReal = realpathSync(resolve(ws.root));
      this.workspaces.set(ws.name, {
        name: ws.name,
        rootReal,
        description: ws.description,
      });
    }
  }

  listWorkspaces(): Array<{ name: string; description?: string }> {
    return Array.from(this.workspaces.values()).map((ws) => ({
      name: ws.name,
      description: ws.description,
    }));
  }

  resolveSafePath(workspaceName: string, relPath = "."): { ws: ResolvedWorkspace; targetReal: string } {
    const ws = this.workspaces.get(workspaceName);
    if (!ws) {
      throw new Error(`Unknown workspace: "${workspaceName}". Call list_workspaces first.`);
    }

    if (isAbsolute(relPath)) {
      throw new Error("Absolute paths are not allowed; pass a path relative to the workspace root.");
    }

    const candidate = resolve(ws.rootReal, relPath);
    const targetReal = realpathSync(candidate);

    if (!isInsideRoot(ws.rootReal, targetReal)) {
      throw new Error(`Path escapes workspace "${workspaceName}"`);
    }

    checkSensitivePath(ws.rootReal, targetReal);
    return { ws, targetReal };
  }

  private walkFiles(
    ws: ResolvedWorkspace,
    dirReal: string,
    onFile: (fileReal: string, relUnix: string) => boolean
  ): boolean {
    let entries;
    try {
      entries = readdirSync(dirReal, { withFileTypes: true });
    } catch {
      return true;
    }

    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name) || isSensitiveSegment(entry.name)) {
        continue;
      }

      const fullCandidate = resolve(dirReal, entry.name);
      let entryReal: string;
      try {
        entryReal = realpathSync(fullCandidate);
      } catch {
        continue;
      }

      if (!isInsideRoot(ws.rootReal, entryReal)) {
        continue;
      }

      const relUnix = relative(ws.rootReal, entryReal).split(sep).join("/");
      if (entry.isDirectory()) {
        if (!this.walkFiles(ws, entryReal, onFile)) {
          return false;
        }
      } else if (entry.isFile()) {
        if (!onFile(entryReal, relUnix)) {
          return false;
        }
      }
    }
    return true;
  }

  createTools(): McpToolDefinition[] {
    return [
      {
        name: "list_workspaces",
        description: "List all read-only whitelisted workspaces that can be explored.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        handler: () => JSON.stringify(this.listWorkspaces(), null, 2),
      },
      {
        name: "list_dir",
        description: "List files and subdirectories inside a whitelisted workspace.",
        inputSchema: {
          type: "object",
          properties: {
            workspace: { type: "string", description: "Workspace name from list_workspaces" },
            path: { type: "string", description: "Relative directory path (default '.')" },
          },
          required: ["workspace"],
          additionalProperties: false,
        },
        handler: (args) => {
          const workspace = String(args.workspace ?? "");
          const relPath = typeof args.path === "string" && args.path ? args.path : ".";
          const { targetReal } = this.resolveSafePath(workspace, relPath);
          const entries = readdirSync(targetReal, { withFileTypes: true })
            .filter((e) => !IGNORED_DIRS.has(e.name) && !isSensitiveSegment(e.name))
            .slice(0, MAX_LIST_ENTRIES)
            .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
          return entries.length > 0 ? entries.join("\n") : "(empty directory)";
        },
      },
      {
        name: "find_files",
        description: "Find files by glob pattern (e.g. '**/*.ts', '*test*') inside a whitelisted workspace.",
        inputSchema: {
          type: "object",
          properties: {
            workspace: { type: "string", description: "Workspace name from list_workspaces" },
            pattern: { type: "string", description: "Glob pattern to match file paths or basenames" },
            path: { type: "string", description: "Optional relative subdirectory to search under" },
          },
          required: ["workspace", "pattern"],
          additionalProperties: false,
        },
        handler: (args) => {
          const workspace = String(args.workspace ?? "");
          const pattern = String(args.pattern ?? "*");
          const relPath = typeof args.path === "string" && args.path ? args.path : ".";
          const { ws, targetReal } = this.resolveSafePath(workspace, relPath);
          const glob = new Bun.Glob(pattern);
          const results: string[] = [];

          this.walkFiles(ws, targetReal, (_fileReal, relUnix) => {
            if (glob.match(relUnix) || glob.match(basename(relUnix))) {
              results.push(relUnix);
              if (results.length >= MAX_FIND_RESULTS) {
                return false;
              }
            }
            return true;
          });

          return results.length > 0 ? results.join("\n") : "(no matching files)";
        },
      },
      {
        name: "grep_text",
        description: "Search for a keyword or regex pattern in text files inside a whitelisted workspace.",
        inputSchema: {
          type: "object",
          properties: {
            workspace: { type: "string", description: "Workspace name from list_workspaces" },
            query: { type: "string", description: "Search text or regular expression" },
            path: { type: "string", description: "Optional relative subdirectory to search under" },
          },
          required: ["workspace", "query"],
          additionalProperties: false,
        },
        handler: async (args) => {
          const workspace = String(args.workspace ?? "");
          const query = String(args.query ?? "");
          if (!query) {
            throw new Error("query must not be empty");
          }
          const relPath = typeof args.path === "string" && args.path ? args.path : ".";
          const { ws, targetReal } = this.resolveSafePath(workspace, relPath);
          const regex = new RegExp(query, "i");
          const filesToSearch: Array<{ fileReal: string; relUnix: string }> = [];

          this.walkFiles(ws, targetReal, (fileReal, relUnix) => {
            filesToSearch.push({ fileReal, relUnix });
            return filesToSearch.length < 2000;
          });

          const matches: string[] = [];
          for (const { fileReal, relUnix } of filesToSearch) {
            if (matches.length >= MAX_GREP_MATCHES) {
              break;
            }
            const stat = statSync(fileReal);
            if (stat.size > MAX_FILE_BYTES) {
              continue;
            }
            const text = await Bun.file(fileReal).text();
            if (text.includes("\u0000")) {
              continue;
            }
            const lines = text.split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              const line = lines[i]!;
              if (regex.test(line)) {
                matches.push(`${relUnix}:${i + 1}: ${line.slice(0, 200)}`);
                if (matches.length >= MAX_GREP_MATCHES) {
                  break;
                }
              }
            }
          }

          return matches.length > 0 ? matches.join("\n") : "(no matches)";
        },
      },
      {
        name: "read_file",
        description: "Read a slice of lines from a text file inside a whitelisted workspace.",
        inputSchema: {
          type: "object",
          properties: {
            workspace: { type: "string", description: "Workspace name from list_workspaces" },
            path: { type: "string", description: "Relative file path inside the workspace" },
            startLine: { type: "number", description: "1-based start line (default 1)" },
            endLine: { type: "number", description: "1-based inclusive end line (max 250 lines per call)" },
          },
          required: ["workspace", "path"],
          additionalProperties: false,
        },
        handler: async (args) => {
          const workspace = String(args.workspace ?? "");
          const relPath = String(args.path ?? "");
          const { targetReal } = this.resolveSafePath(workspace, relPath);

          const stat = statSync(targetReal);
          if (!stat.isFile()) {
            throw new Error("Target path is not a file");
          }
          if (stat.size > MAX_FILE_BYTES) {
            throw new Error(`File too large (${stat.size} bytes; max ${MAX_FILE_BYTES})`);
          }

          const content = await Bun.file(targetReal).text();
          const lines = content.split(/\r?\n/);
          const start = Math.max(1, Math.floor(Number(args.startLine ?? 1)));
          const requestedEnd = args.endLine !== undefined ? Math.floor(Number(args.endLine)) : start + MAX_READ_LINES - 1;
          const end = Math.min(lines.length, Math.min(requestedEnd, start + MAX_READ_LINES - 1));

          const numbered = lines.slice(start - 1, end).map((line, idx) => `${start + idx}: ${line}`);
          const header = `Showing lines ${start}-${end} of ${lines.length}`;
          return `${header}\n${numbered.join("\n")}`;
        },
      },
    ];
  }
}
