import { resolve } from "node:path";
import type { AgentBridge } from "../agent-bridge";
import { DEFAULT_TIMEZONE } from "../scheduler/rules";
import type { TaskExecutionContext, TaskExecutionResult, TaskHandler } from "../scheduler/types";

export interface CodeReviewTaskConfig {
  readonly repoName: string;
  readonly repoPath: string;
  readonly remote: string;
  readonly branch: string;
  readonly rangeMode: "watermark" | "yesterday";
  readonly notifyOnEmpty: boolean;
  readonly maxDiffBytes: number;
  readonly excludePatterns: readonly string[];
  readonly focusPrompt?: string;
}

export interface CodeReviewState {
  readonly lastReviewedSha?: string;
  readonly lastReviewedAt?: number;
}

interface CommitInfo {
  readonly hash: string;
  readonly shortHash: string;
  readonly author: string;
  readonly date: string;
  readonly subject: string;
}

const DEFAULT_EXCLUDE_PATTERNS: readonly string[] = [
  "*.lock",
  "package-lock.json",
  "bun.lock",
  "pnpm-lock.yaml",
  "yarn.lock",
  "go.sum",
  "*.min.js",
  "*.min.css",
  "*.pb.go",
  "*.map",
];

const DEFAULT_MAX_DIFF_BYTES = 80_000;
const GIT_TIMEOUT_MS = 30_000;

export function validateCodeReviewConfig(raw: unknown): CodeReviewTaskConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("code_review config must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const repoName = typeof obj.repoName === "string" ? obj.repoName.trim() : "";
  const repoPath = typeof obj.repoPath === "string" ? obj.repoPath.trim() : "";
  const branch = typeof obj.branch === "string" ? obj.branch.trim() : "";
  const remote = typeof obj.remote === "string" && obj.remote.trim() ? obj.remote.trim() : "origin";

  if (!repoName) throw new Error("code_review.repoName is required");
  if (!repoPath) throw new Error("code_review.repoPath is required");
  if (!branch) throw new Error("code_review.branch is required");

  const rangeMode =
    obj.rangeMode === "yesterday" ? "yesterday" : obj.rangeMode === undefined || obj.rangeMode === "watermark" ? "watermark" : undefined;
  if (!rangeMode) {
    throw new Error(`Invalid code_review.rangeMode: "${String(obj.rangeMode)}" (expected "watermark" or "yesterday")`);
  }

  const maxDiffBytes =
    typeof obj.maxDiffBytes === "number" && Number.isFinite(obj.maxDiffBytes) && obj.maxDiffBytes > 0
      ? Math.floor(obj.maxDiffBytes)
      : DEFAULT_MAX_DIFF_BYTES;

  const excludePatterns = Array.isArray(obj.excludePatterns)
    ? obj.excludePatterns.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    : [...DEFAULT_EXCLUDE_PATTERNS];

  const focusPrompt = typeof obj.focusPrompt === "string" && obj.focusPrompt.trim() ? obj.focusPrompt.trim() : undefined;

  return {
    repoName,
    repoPath: resolve(repoPath),
    remote,
    branch,
    rangeMode,
    notifyOnEmpty: Boolean(obj.notifyOnEmpty),
    maxDiffBytes,
    excludePatterns,
    focusPrompt,
  };
}

async function runGit(
  repoPath: string,
  args: readonly string[],
  signal?: AbortSignal,
  timeoutMs = GIT_TIMEOUT_MS
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(["git", ...args], {
    cwd: repoPath,
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    proc.kill();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (aborted) {
      const err = new Error("git command aborted");
      err.name = "AbortError";
      throw err;
    }
    if (timedOut) {
      throw new Error(`git ${args.join(" ")} timed out after ${timeoutMs}ms`);
    }
    return { stdout, stderr, exitCode };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    clearTimeout(timer);
  }
}

function getLocalDateParts(timestamp: number, timeZone: string): { year: number; month: number; day: number } {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = formatter.formatToParts(new Date(timestamp));
  const year = Number(parts.find((p) => p.type === "year")?.value);
  const month = Number(parts.find((p) => p.type === "month")?.value);
  const day = Number(parts.find((p) => p.type === "day")?.value);
  return { year, month, day };
}

/**
 * Compute `[yesterday 00:00, today 00:00)` in the given IANA timezone as ISO UTC strings.
 */
export function getYesterdayWindow(now: number, timeZone: string): {
  sinceIso: string;
  untilIso: string;
  label: string;
} {
  const today = getLocalDateParts(now, timeZone);
  const todayMidUtc = Date.UTC(today.year, today.month - 1, today.day);
  const yesterdayMidUtc = todayMidUtc - 24 * 60 * 60 * 1000;

  // Approximate timezone offset at `now` using formatted local time vs UTC.
  const localStr = new Date(now).toLocaleString("sv-SE", { timeZone });
  const localAsUtc = Date.parse(`${localStr.replace(" ", "T")}Z`);
  const offsetMs = Number.isFinite(localAsUtc) ? localAsUtc - Math.floor(now / 1000) * 1000 : 0;

  const sinceMs = yesterdayMidUtc - offsetMs;
  const untilMs = todayMidUtc - offsetMs;
  const yParts = getLocalDateParts(sinceMs + 12 * 3600_000, timeZone);
  const pad2 = (n: number) => String(n).padStart(2, "0");

  return {
    sinceIso: new Date(sinceMs).toISOString(),
    untilIso: new Date(untilMs).toISOString(),
    label: `${yParts.year}-${pad2(yParts.month)}-${pad2(yParts.day)}`,
  };
}

function parseCommitLog(output: string): CommitInfo[] {
  const commits: CommitInfo[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [hash = "", shortHash = "", author = "", date = "", ...subjectParts] = line.split("\t");
    if (!hash) continue;
    commits.push({
      hash,
      shortHash,
      author,
      date,
      subject: subjectParts.join("\t"),
    });
  }
  return commits;
}

function buildExcludePathspecs(patterns: readonly string[]): string[] {
  return patterns.map((p) => `:(exclude)${p}`);
}

function truncateUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  let sliced = buf.subarray(0, maxBytes).toString("utf8");
  // Trim any incomplete trailing line.
  const lastNewline = sliced.lastIndexOf("\n");
  if (lastNewline > 0) {
    sliced = sliced.slice(0, lastNewline);
  }
  return { text: sliced, truncated: true };
}

export interface CodeReviewPreparedData {
  readonly headSha: string;
  readonly rangeLabel: string;
  readonly commits: readonly CommitInfo[];
  readonly stat: string;
  readonly diff: string;
  readonly diffTruncated: boolean;
}

export async function prepareCodeReviewData(
  config: CodeReviewTaskConfig,
  options: {
    timeZone: string;
    lastReviewedSha?: string;
    now?: number;
    signal?: AbortSignal;
    skipFetch?: boolean;
  }
): Promise<CodeReviewPreparedData | { empty: true; headSha: string; rangeLabel: string }> {
  const ref = `${config.remote}/${config.branch}`;

  if (!options.skipFetch) {
    const fetchRes = await runGit(config.repoPath, ["fetch", config.remote, config.branch], options.signal);
    if (fetchRes.exitCode !== 0) {
      throw new Error(
        `git fetch ${config.remote} ${config.branch} failed: ${fetchRes.stderr.trim() || fetchRes.stdout.trim()}`
      );
    }
  }

  const revRes = await runGit(config.repoPath, ["rev-parse", ref], options.signal);
  if (revRes.exitCode !== 0) {
    throw new Error(`git rev-parse ${ref} failed: ${revRes.stderr.trim() || revRes.stdout.trim()}`);
  }
  const headSha = revRes.stdout.trim();

  const now = options.now ?? Date.now();
  let useWatermarkRange = false;
  let logRangeArgs: string[] = [];
  let rangeLabel = "";

  if (config.rangeMode === "watermark" && options.lastReviewedSha) {
    if (options.lastReviewedSha === headSha) {
      return {
        empty: true,
        headSha,
        rangeLabel: `${options.lastReviewedSha.slice(0, 8)}..${headSha.slice(0, 8)}`,
      };
    }
    const checkOld = await runGit(
      config.repoPath,
      ["cat-file", "-e", `${options.lastReviewedSha}^{commit}`],
      options.signal
    );
    if (checkOld.exitCode === 0) {
      useWatermarkRange = true;
      const spec = `${options.lastReviewedSha}..${headSha}`;
      logRangeArgs = [spec];
      rangeLabel = `${options.lastReviewedSha.slice(0, 8)}..${headSha.slice(0, 8)}`;
    }
  }

  if (!useWatermarkRange) {
    const win = getYesterdayWindow(now, options.timeZone);
    logRangeArgs = [ref, `--since=${win.sinceIso}`, `--until=${win.untilIso}`];
    rangeLabel = win.label;
  }

  const logRes = await runGit(
    config.repoPath,
    ["log", ...logRangeArgs, "--no-merges", "--pretty=format:%H%x09%h%x09%an%x09%ad%x09%s", "--date=iso"],
    options.signal
  );
  if (logRes.exitCode !== 0) {
    throw new Error(`git log failed: ${logRes.stderr.trim() || logRes.stdout.trim()}`);
  }

  const commits = parseCommitLog(logRes.stdout);
  if (commits.length === 0) {
    return { empty: true, headSha, rangeLabel };
  }

  const pathspecs = [".", ...buildExcludePathspecs(config.excludePatterns)];
  let stat = "";
  let rawDiff = "";

  if (useWatermarkRange && options.lastReviewedSha) {
    const rangeSpec = `${options.lastReviewedSha}..${headSha}`;
    const statRes = await runGit(config.repoPath, ["diff", "--stat", rangeSpec, "--", ...pathspecs], options.signal);
    if (statRes.exitCode === 0) stat = statRes.stdout.trim();
    const diffRes = await runGit(config.repoPath, ["diff", rangeSpec, "--", ...pathspecs], options.signal);
    if (diffRes.exitCode === 0) rawDiff = diffRes.stdout;
  } else {
    const oldest = commits[commits.length - 1]!.hash;
    const newest = commits[0]!.hash;
    const parentCheck = await runGit(config.repoPath, ["rev-parse", `${oldest}^`], options.signal);
    const rangeSpec = parentCheck.exitCode === 0 ? `${oldest}^..${newest}` : `${oldest}..${newest}`;
    if (parentCheck.exitCode !== 0 && commits.length === 1) {
      const statRes = await runGit(config.repoPath, ["show", "--stat", "--format=", oldest, "--", ...pathspecs], options.signal);
      if (statRes.exitCode === 0) stat = statRes.stdout.trim();
      const diffRes = await runGit(config.repoPath, ["show", "--format=", oldest, "--", ...pathspecs], options.signal);
      if (diffRes.exitCode === 0) rawDiff = diffRes.stdout;
    } else {
      const statRes = await runGit(config.repoPath, ["diff", "--stat", rangeSpec, "--", ...pathspecs], options.signal);
      if (statRes.exitCode === 0) stat = statRes.stdout.trim();
      const diffRes = await runGit(config.repoPath, ["diff", rangeSpec, "--", ...pathspecs], options.signal);
      if (diffRes.exitCode === 0) rawDiff = diffRes.stdout;
    }
  }

  const { text: diff, truncated: diffTruncated } = truncateUtf8Bytes(rawDiff, config.maxDiffBytes);
  return {
    headSha,
    rangeLabel,
    commits,
    stat,
    diff,
    diffTruncated,
  };
}

export function buildCodeReviewPrompt(config: CodeReviewTaskConfig, data: CodeReviewPreparedData): string {
  const commitLines = data.commits.map(
    (c) => `- \`${c.shortHash}\` ${c.subject} (${c.author}, ${c.date})`
  );

  const sections = [
    "你是一名严谨的资深后端工程师，请对以下远端分支的新增提交执行只读 Code Review。",
    "",
    `## 审查目标`,
    `- 仓库：${config.repoName}`,
    `- 分支：\`${config.remote}/${config.branch}\``,
    `- 范围：\`${data.rangeLabel}\`（共 ${data.commits.length} 个非 merge 提交）`,
    "",
    "## 提交清单",
    ...commitLines,
  ];

  if (data.stat) {
    sections.push("", "## 变更统计（已排除 lockfile 与构建产物）", "```text", data.stat, "```");
  }

  if (data.diff.trim()) {
    sections.push(
      "",
      data.diffTruncated
        ? "## 核心 Diff（超出长度限制已截断，必要时请用 `git show <commit>` 或 `Read` 按需查阅完整代码）"
        : "## 核心 Diff",
      "```diff",
      data.diff.trim(),
      "```"
    );
  }

  sections.push(
    "",
    "## 审查标准（高信噪比）",
    "1. 只关注真正影响线上稳定性、正确性、安全性或性能的问题：",
    "   - **P0（严重）**：必定导致崩溃、数据损坏/丢失、资金/权限严重漏洞、死锁或线上事故。",
    "   - **P1（风险）**：边界条件遗漏、空值/异常吞噬、并发竞态、事务缺失、慢查询/N+1、兼容性破坏。",
    "   - **P2（建议）**：确实值得改进的可维护性或错误处理细节（最多 3 条，不要吹毛求疵）。",
    "2. 每条问题必须标明：`commit 短哈希`、`相对文件路径`、具体风险说明与简短修复建议。",
    "3. 如果本次改动没有实质风险，请明确写「未发现明显风险」，不要为了凑数编造问题。",
    "4. 需要查看被调用方或上下文时，请基于远端分支只读查看（`git show <commit>:<path>` 或只读文件工具），不要受本地工作区未提交改动影响。",
    "5. **输出格式（适配钉钉 Markdown）**：",
    "   - 使用 `###` 标题与无序列表，**不要使用 Markdown 表格**。",
    "   - 不要输出本机盘符或完整本地绝对路径，只使用相对路径。",
    "   - 控制篇幅精炼清晰，包含：`### 变更概览`、`### 风险与问题`（按 P0/P1/P2 分组）、`### 总结`。"
  );

  if (config.focusPrompt) {
    sections.push("", "## 团队额外关注点", config.focusPrompt);
  }

  return sections.join("\n");
}

export interface CodeReviewHandlerOptions {
  readonly agent: AgentBridge;
  readonly clock?: () => number;
  readonly skipFetch?: boolean;
}

export function createCodeReviewHandler(options: CodeReviewHandlerOptions): TaskHandler<CodeReviewTaskConfig> {
  const clock = options.clock ?? (() => Date.now());

  return {
    type: "code_review",
    validateConfig: validateCodeReviewConfig,
    async execute(config: CodeReviewTaskConfig, ctx: TaskExecutionContext): Promise<TaskExecutionResult> {
      const timeZone = ctx.job.schedule.type === "cron" ? ctx.job.schedule.timezone : DEFAULT_TIMEZONE;
      const state = ctx.getState<CodeReviewState>();

      const prepared = await prepareCodeReviewData(config, {
        timeZone,
        lastReviewedSha: state?.lastReviewedSha,
        now: clock(),
        signal: ctx.signal,
        skipFetch: options.skipFetch,
      });

      if ("empty" in prepared) {
        if (config.rangeMode === "watermark") {
          ctx.setState<CodeReviewState>({
            lastReviewedSha: prepared.headSha,
            lastReviewedAt: clock(),
          });
        }
        if (!config.notifyOnEmpty) {
          return { silent: true };
        }
        return {
          output: `### 代码审查 · ${config.repoName}\n- 分支：\`${config.remote}/${config.branch}\`\n- 范围：\`${prepared.rangeLabel}\`\n- 结果：无新增提交，跳过本次审查。`,
          summary: `${config.repoName} (${prepared.rangeLabel}): 无新增提交`,
        };
      }

      const prompt = buildCodeReviewPrompt(config, prepared);
      const report = await options.agent.ask(`code-review-${ctx.job.id}-${ctx.run.id}`, prompt, {
        ephemeral: true,
        signal: ctx.signal,
      });

      if (config.rangeMode === "watermark") {
        ctx.setState<CodeReviewState>({
          lastReviewedSha: prepared.headSha,
          lastReviewedAt: clock(),
        });
      }

      const header = `### 代码审查 · ${config.repoName} (\`${config.remote}/${config.branch}\`)\n> 范围：\`${prepared.rangeLabel}\` · 提交数：${prepared.commits.length}`;
      const output = report.startsWith("###") ? report : `${header}\n\n${report}`;
      return {
        output,
        summary: `${config.repoName} (${prepared.rangeLabel}): 已审查 ${prepared.commits.length} 个提交`,
      };
    },
  };
}
