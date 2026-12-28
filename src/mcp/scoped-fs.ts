import { readdirSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type { McpToolDefinition } from "./host-tool-server";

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
const MAX_GREP_PER_FILE = 10;
const MAX_READ_LINES = 250;
const MAX_FILE_BYTES = 1_000_000;

const RG_EXCLUDE_GLOBS = [
  "!.git/**",
  "!node_modules/**",
  "!.svn/**",
  "!.hg/**",
  "!dist/**",
  "!build/**",
  "!target/**",
  "!.env",
  "!.env.*",
  "!config.json",
  "!id_rsa",
  "!id_ed25519",
  "!*.pem",
  "!*.key",
  "!*.p12",
  "!*.pfx",
  "!*.jks",
  "!*.keystore",
  "!secret.*",
  "!secrets.*",
] as const;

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
  private readonly allowedRoots: readonly string[];

  constructor(allowedPaths: readonly string[]) {
    this.allowedRoots = allowedPaths.map((p) => realpathSync(resolve(p)));
  }

  resolveSafePath(inputPath: string): { rootReal: string; targetReal: string } {
    if (!inputPath.trim()) {
      throw new Error("Path is required");
    }

    const targetReal = realpathSync(resolve(inputPath));
    const matchedRoot = this.allowedRoots.find((rootReal) => isInsideRoot(rootReal, targetReal));
    if (!matchedRoot) {
      throw new Error("Access denied: path is outside allowed directories");
    }

    checkSensitivePath(matchedRoot, targetReal);
    return { rootReal: matchedRoot, targetReal };
  }

  private walkFiles(
    rootReal: string,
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

      if (!isInsideRoot(rootReal, entryReal)) {
        continue;
      }

      const relUnix = relative(rootReal, entryReal).split(sep).join("/");
      if (entry.isDirectory()) {
        if (!this.walkFiles(rootReal, entryReal, onFile)) {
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
        name: "list_dir",
        description: "List files and subdirectories inside an allowed directory path.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Directory path to list" },
          },
          required: ["path"],
          additionalProperties: false,
        },
        handler: (args) => {
          const { targetReal } = this.resolveSafePath(String(args.path ?? ""));
          const entries = readdirSync(targetReal, { withFileTypes: true })
            .filter((e) => !IGNORED_DIRS.has(e.name) && !isSensitiveSegment(e.name))
            .slice(0, MAX_LIST_ENTRIES)
            .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
          return entries.length > 0 ? entries.join("\n") : "(empty directory)";
        },
      },
      {
        name: "find_files",
        description: "Find files by glob pattern (e.g. '**/*.php', '*test*') under an allowed directory path.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Directory path to search under" },
            pattern: { type: "string", description: "Glob pattern to match file paths or basenames" },
          },
          required: ["path", "pattern"],
          additionalProperties: false,
        },
        handler: (args) => {
          const pattern = String(args.pattern ?? "*");
          const { rootReal, targetReal } = this.resolveSafePath(String(args.path ?? ""));
          const glob = new Bun.Glob(pattern);
          const results: string[] = [];

          this.walkFiles(rootReal, targetReal, (_fileReal, relUnix) => {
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
        description: "Search for a keyword or regex pattern in text files under an allowed directory path.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Directory path to search under" },
            query: { type: "string", description: "Search text or regular expression" },
          },
          required: ["path", "query"],
          additionalProperties: false,
        },
        handler: async (args) => {
          const query = String(args.query ?? "");
          if (!query) {
            throw new Error("query must not be empty");
          }
          const { rootReal, targetReal } = this.resolveSafePath(String(args.path ?? ""));
          const rgBin = Bun.which("rg") ?? "rg";
          const rgArgs = [
            "--no-heading",
            "--with-filename",
            "--line-number",
            "--color=never",
            "--ignore-case",
            "--no-follow",
            "--max-filesize=1M",
            `--max-count=${MAX_GREP_PER_FILE}`,
            ...RG_EXCLUDE_GLOBS.flatMap((g) => ["--glob", g]),
            "--",
            query,
            targetReal,
          ];

          const proc = Bun.spawn([rgBin, ...rgArgs], {
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          });

          const [stdout, stderr, exitCode] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited,
          ]);

          if (exitCode === 1) {
            return "(no matches)";
          }
          if (exitCode !== 0) {
            throw new Error(`rg failed (${exitCode}): ${stderr.trim() || "unknown error"}`);
          }

          const matches: string[] = [];
          for (const rawLine of stdout.split(/\r?\n/)) {
            if (!rawLine) {
              continue;
            }
            // Format: <path>:<line>:<text> (on Windows <path> starts with drive letter e.g. D:\...)
            const match = /^((?:[A-Za-z]:)?[^:]+):(\d+):(.*)$/.exec(rawLine);
            if (!match) {
              continue;
            }
            const [, filePath, lineNum, lineText] = match;
            const relUnix = relative(rootReal, filePath!).split(sep).join("/");
            if (relUnix.startsWith("..") || relUnix.split("/").some((seg) => isSensitiveSegment(seg))) {
              continue;
            }
            matches.push(`${relUnix}:${lineNum}: ${lineText!.slice(0, 200)}`);
            if (matches.length >= MAX_GREP_MATCHES) {
              break;
            }
          }

          return matches.length > 0 ? matches.join("\n") : "(no matches)";
        },
      },
      {
        name: "read_file",
        description: "Read a slice of lines from a text file inside an allowed directory.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "File path to read" },
            startLine: { type: "number", description: "1-based start line (default 1)" },
            endLine: { type: "number", description: "1-based inclusive end line (max 250 lines per call)" },
          },
          required: ["path"],
          additionalProperties: false,
        },
        handler: async (args) => {
          const { targetReal } = this.resolveSafePath(String(args.path ?? ""));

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
          const requestedEnd =
            args.endLine !== undefined ? Math.floor(Number(args.endLine)) : start + MAX_READ_LINES - 1;
          const end = Math.min(lines.length, Math.min(requestedEnd, start + MAX_READ_LINES - 1));

          const numbered = lines.slice(start - 1, end).map((line, idx) => `${start + idx}: ${line}`);
          const header = `Showing lines ${start}-${end} of ${lines.length}`;
          return `${header}\n${numbered.join("\n")}`;
        },
      },
    ];
  }
}
