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
 * Compute `[YYYY-MM-DD 00:00, next day 00:00)` in the given IANA timezone as ISO UTC strings.
 */
export function getDateWindow(dateStr: string, timeZone: string): {
  sinceIso: string;
  untilIso: string;
  label: string;
} {
  const match = dateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    throw new Error(`Invalid date format "${dateStr}" (expected YYYY-MM-DD)`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const startUtc = Date.UTC(year, month - 1, day);
  const checkDate = new Date(startUtc);
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() !== month - 1 ||
    checkDate.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date: "${dateStr}"`);
  }
  const endUtc = startUtc + 24 * 60 * 60 * 1000;

  // Compute timezone offset at mid-day of the target date.
  const probe = startUtc + 12 * 3600_000;
  const localStr = new Date(probe).toLocaleString("sv-SE", { timeZone });
  const localAsUtc = Date.parse(`${localStr.replace(" ", "T")}Z`);
  const offsetMs = Number.isFinite(localAsUtc) ? localAsUtc - probe : 0;

  return {
    sinceIso: new Date(startUtc - offsetMs).toISOString(),
    untilIso: new Date(endUtc - offsetMs).toISOString(),
    label: dateStr.trim(),
  };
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
  const yParts = getLocalDateParts(Date.UTC(today.year, today.month - 1, today.day) - 12 * 3600_000, timeZone);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  return getDateWindow(`${yParts.year}-${pad2(yParts.month)}-${pad2(yParts.day)}`, timeZone);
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
    date?: string;
    range?: string;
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
  const explicitRange = options.range?.trim();
  const explicitDate = options.date?.trim();
  let diffRangeSpec: string | undefined;
  let singleCommit: string | undefined;
  let logRangeArgs: string[] = [];
  let rangeLabel = "";

  if (explicitRange) {
    if (explicitRange.includes("..")) {
      diffRangeSpec = explicitRange;
      logRangeArgs = [explicitRange];
      rangeLabel = explicitRange;
    } else {
      singleCommit = explicitRange;
      logRangeArgs = ["-n", "1", explicitRange];
      rangeLabel = explicitRange;
    }
  } else if (explicitDate) {
    const win = getDateWindow(explicitDate, options.timeZone);
    logRangeArgs = [ref, `--since=${win.sinceIso}`, `--until=${win.untilIso}`];
    rangeLabel = win.label;
  } else if (config.rangeMode === "watermark" && options.lastReviewedSha) {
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
      diffRangeSpec = `${options.lastReviewedSha}..${headSha}`;
      logRangeArgs = [diffRangeSpec];
      rangeLabel = `${options.lastReviewedSha.slice(0, 8)}..${headSha.slice(0, 8)}`;
    } else {
      const win = getYesterdayWindow(now, options.timeZone);
      logRangeArgs = [ref, `--since=${win.sinceIso}`, `--until=${win.untilIso}`];
      rangeLabel = win.label;
    }
  } else {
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

  if (singleCommit) {
    const statRes = await runGit(config.repoPath, ["show", "--stat", "--format=", singleCommit, "--", ...pathspecs], options.signal);
    if (statRes.exitCode === 0) stat = statRes.stdout.trim();
    const diffRes = await runGit(config.repoPath, ["show", "--format=", singleCommit, "--", ...pathspecs], options.signal);
    if (diffRes.exitCode === 0) rawDiff = diffRes.stdout;
  } else if (diffRangeSpec) {
    const statRes = await runGit(config.repoPath, ["diff", "--stat", diffRangeSpec, "--", ...pathspecs], options.signal);
    if (statRes.exitCode === 0) stat = statRes.stdout.trim();
    const diffRes = await runGit(config.repoPath, ["diff", diffRangeSpec, "--", ...pathspecs], options.signal);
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

export const NO_CRITICAL_ISSUES_MARKER = "NO_CRITICAL_ISSUES";

export function buildCodeReviewPrompt(config: CodeReviewTaskConfig, data: CodeReviewPreparedData): string {
  const commitLines = data.commits.map(
    (c) => `- \`${c.shortHash}\` ${c.subject} (${c.author}, ${c.date})`
  );

  const sections = [
    "你的唯一职责是：检查以下新增提交中是否存在**会导致线上故障的确定性严重缺陷**。",
    "",
    "你不是代码风格审查员，也不是代码导师。**默认结论是「无严重问题」**——误报或对同事代码提非必要建议的危害，远大于漏掉细节优化。",
    "",
    "## 审查目标",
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
        ? "## 核心 Diff（超出长度限制已截断，必要时请用 `git show <commit>` 或只读文件工具按需查阅完整代码）"
        : "## 核心 Diff",
      "```diff",
      data.diff.trim(),
      "```"
    );
  }

  sections.push(
    "",
    "## 判定标准（必须同时满足两条才允许上报）",
    "1. **后果严重**：必定或高概率导致以下问题之一：",
    "   - 服务崩溃 / Panic / 不可恢复的异常",
    "   - 数据损坏、数据丢失、状态错乱、资金或核心数值计算错误",
    "   - 死锁、竞态条件、连接/内存/协程等严重资源泄漏",
    "   - 安全漏洞、越权访问、敏感信息泄露",
    "   - 明显的逻辑错误（如条件取反、错误分支、破坏线上兼容性的协议/数据结构变更）",
    "2. **证据确凿**：能基于本次 diff 与上下文代码给出明确的触发路径和因果链，而非主观猜测。",
    "",
    "## 强制证伪与禁区（非常重要）",
    "- **先证伪再上报**：发现疑似问题时，必须先用只读工具检查调用方、类型定义、框架约定或配置，确认上游未拦截且并非刻意设计。查证后仍无法确认为真缺陷的，**一律不报**。",
    "- **严禁报告以下内容**：",
    "  - 代码风格、命名、注释、格式、可读性、函数拆分或重构建议",
    "  - “理论上可能”“如果上游传入空值”“建议增加防御性校验/日志/单测”等未验证假设",
    "  - 轻微性能波动或不影响正确性的细节改进",
    "- 绝不为了体现“认真审查过”而凑问题。",
    "",
    "## 输出规则（严格遵守）",
    `- **若未发现符合上述标准的严重问题**：仅输出单独一行 \`${NO_CRITICAL_ISSUES_MARKER}\`，不要输出任何其他解释、总结或评价。`,
    "- **若确实发现严重问题**：",
    "  - 语气客观、克制、就事论事，只陈述技术事实与故障后果，不评价作者或代码质量。",
    "  - 使用钉钉友好的 Markdown（`###` 标题 + 无序列表 + 行内代码，**不使用表格**，**不输出本机盘符或绝对路径**）。",
    "  - 仅列出达到门槛的问题，每条固定包含：",
    "    - **位置**：`commit 短哈希` · `相对文件路径`（附关键函数/符号名）",
    "    - **问题与后果**：具体触发条件及确定性故障后果",
    "    - **验证依据**：结合 diff 或上下文代码确认的事实",
    "    - **修复方向**：一句话说明最小修复方案"
  );

  if (config.focusPrompt) {
    sections.push("", "## 团队额外关注点", config.focusPrompt);
  }

  return sections.join("\n");
}

function isNoCriticalIssuesReport(report: string): boolean {
  const normalized = report.trim().replace(/^`+|`+$/g, "").trim();
  return normalized === NO_CRITICAL_ISSUES_MARKER;
}

export interface CodeReviewHandlerOptions {
  readonly agent: AgentBridge;
  readonly clock?: () => number;
  readonly skipFetch?: boolean;
  readonly date?: string;
  readonly range?: string;
  readonly onPrepared?: (data: CodeReviewPreparedData) => void;
}

export function createCodeReviewHandler(options: CodeReviewHandlerOptions): TaskHandler<CodeReviewTaskConfig> {
  const clock = options.clock ?? (() => Date.now());
  const isManualOverride = Boolean(options.date?.trim() || options.range?.trim());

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
        date: options.date,
        range: options.range,
      });

      if ("empty" in prepared) {
        if (!isManualOverride && config.rangeMode === "watermark") {
          ctx.setState<CodeReviewState>({
            lastReviewedSha: prepared.headSha,
            lastReviewedAt: clock(),
          });
        }
        const summary = `${config.repoName} (${prepared.rangeLabel}): 无新增提交`;
        if (!config.notifyOnEmpty) {
          return { silent: true, summary };
        }
        return {
          output: `### 代码审查 · ${config.repoName}\n- 分支：\`${config.remote}/${config.branch}\`\n- 范围：\`${prepared.rangeLabel}\`\n- 结果：无新增提交，跳过本次审查。`,
          summary,
        };
      }

      options.onPrepared?.(prepared);

      const prompt = buildCodeReviewPrompt(config, prepared);
      const report = await options.agent.ask(`code-review-${ctx.job.id}-${ctx.run.id}`, prompt, {
        ephemeral: true,
        signal: ctx.signal,
      });

      if (!isManualOverride && config.rangeMode === "watermark") {
        ctx.setState<CodeReviewState>({
          lastReviewedSha: prepared.headSha,
          lastReviewedAt: clock(),
        });
      }

      if (isNoCriticalIssuesReport(report)) {
        return {
          silent: true,
          summary: `${config.repoName} (${prepared.rangeLabel}): 已审查 ${prepared.commits.length} 个提交，未发现严重问题`,
        };
      }

      const header = `### 代码审查风险提示 · ${config.repoName} (\`${config.remote}/${config.branch}\`)\n> 范围：\`${prepared.rangeLabel}\` · 提交数：${prepared.commits.length}`;
      const output = report.startsWith("###") ? report : `${header}\n\n${report}`;
      return {
        output,
        summary: `${config.repoName} (${prepared.rangeLabel}): 已审查 ${prepared.commits.length} 个提交`,
      };
    },
  };
}
