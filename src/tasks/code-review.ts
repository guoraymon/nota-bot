import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { killProcessTree, type AgentBridge } from "../agent-bridge";
import type { McpToolDefinition } from "../mcp/host-tool-server";
import { DEFAULT_JOB_TIMEOUT_MS, DEFAULT_TIMEZONE } from "../scheduler/rules";
import type { TaskExecutionContext, TaskExecutionResult, TaskHandler } from "../scheduler/types";
import {
  formatDateInTimeZone,
  isStandardWeekday,
  parseYearMonthDay,
  type CnWorkdayCalendar,
} from "../scheduler/workday-calendar";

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
  "composer.lock",
  "go.sum",
  "*.min.js",
  "*.min.css",
  "*.pb.go",
  "*.map",
];

const CODE_REVIEW_ALLOWED_TOOLS: readonly string[] = ["Read", "Grep", "Glob"];

const DEFAULT_MAX_DIFF_BYTES = 80_000;
const GIT_TIMEOUT_MS = 30_000;
const WORKTREE_ADD_TIMEOUT_MS = 180_000;
const WORKTREE_CHECKOUT_TIMEOUT_MS = 60_000;
const DEFAULT_WORKTREE_ROOT = resolve(".schedule", "worktrees");

const worktreeQueues = new Map<string, Promise<unknown>>();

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

  const extraExcludes = Array.isArray(obj.excludePatterns)
    ? obj.excludePatterns.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    : [];
  const excludePatterns = Array.from(new Set([...DEFAULT_EXCLUDE_PATTERNS, ...extraExcludes]));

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
    killProcessTree(proc);
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    killProcessTree(proc);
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

function previousStandardWeekday(dateStr: string): string {
  const { year, month, day } = parseYearMonthDay(dateStr);
  const cursor = new Date(Date.UTC(year, month - 1, day));
  const pad2 = (n: number) => String(n).padStart(2, "0");
  for (let i = 0; i < 14; i++) {
    cursor.setUTCDate(cursor.getUTCDate() - 1);
    const candidate = `${cursor.getUTCFullYear()}-${pad2(cursor.getUTCMonth() + 1)}-${pad2(cursor.getUTCDate())}`;
    if (isStandardWeekday(candidate)) {
      return candidate;
    }
  }
  throw new Error(`No weekday found before ${dateStr}`);
}

/**
 * Compute `[previousWorkday 00:00, today 00:00)` in the given IANA timezone as ISO UTC strings.
 * When `previousWorkday` is yesterday, label is `YYYY-MM-DD`; across weekends/holidays it is `start..end`.
 */
export function getWorkdayLookbackWindow(
  now: number,
  timeZone: string,
  workdayCalendar?: Pick<CnWorkdayCalendar, "previousWorkday">
): {
  sinceIso: string;
  untilIso: string;
  label: string;
} {
  const todayStr = formatDateInTimeZone(now, timeZone);
  const yesterdayWin = getYesterdayWindow(now, timeZone);
  const prevWorkdayStr = workdayCalendar
    ? workdayCalendar.previousWorkday(todayStr)
    : previousStandardWeekday(todayStr);
  const startWin = getDateWindow(prevWorkdayStr, timeZone);
  const todayWin = getDateWindow(todayStr, timeZone);
  return {
    sinceIso: startWin.sinceIso,
    untilIso: todayWin.sinceIso,
    label:
      prevWorkdayStr === yesterdayWin.label
        ? prevWorkdayStr
        : `${prevWorkdayStr}..${yesterdayWin.label}`,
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
  return patterns.map((p) => (p.includes("/") ? `:(glob,exclude)${p}` : `:(exclude)${p}`));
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
  readonly targetSha: string;
  readonly rangeLabel: string;
  readonly commits: readonly CommitInfo[];
  readonly stat: string;
  readonly diff: string;
  readonly diffTruncated: boolean;
}

export interface CodeReviewEmptyResult {
  readonly empty: true;
  readonly emptyReason: "no_commits" | "excluded_only";
  readonly headSha: string;
  readonly rangeLabel: string;
  readonly commitCount: number;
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
    workdaysOnly?: boolean;
    workdayCalendar?: Pick<CnWorkdayCalendar, "previousWorkday">;
  }
): Promise<CodeReviewPreparedData | CodeReviewEmptyResult> {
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
  const resolveLookbackWindow = () =>
    options.workdaysOnly
      ? getWorkdayLookbackWindow(now, options.timeZone, options.workdayCalendar)
      : getYesterdayWindow(now, options.timeZone);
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
        emptyReason: "no_commits",
        headSha,
        rangeLabel: `${options.lastReviewedSha.slice(0, 8)}..${headSha.slice(0, 8)}`,
        commitCount: 0,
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
      const win = resolveLookbackWindow();
      logRangeArgs = [ref, `--since=${win.sinceIso}`, `--until=${win.untilIso}`];
      rangeLabel = win.label;
    }
  } else {
    const win = resolveLookbackWindow();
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
    return {
      empty: true,
      emptyReason: "no_commits",
      headSha,
      rangeLabel,
      commitCount: 0,
    };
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

  if (!rawDiff.trim()) {
    return {
      empty: true,
      emptyReason: "excluded_only",
      headSha,
      rangeLabel,
      commitCount: commits.length,
    };
  }

  const targetSha = commits[0]!.hash;
  const { text: diff, truncated: diffTruncated } = truncateUtf8Bytes(rawDiff, config.maxDiffBytes);
  return {
    headSha,
    targetSha,
    rangeLabel,
    commits,
    stat,
    diff,
    diffTruncated,
  };
}

function sanitizeWorktreeKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+|_+$/g, "") || "default";
}

async function withPersistentWorktree<T>(
  repoPath: string,
  jobKey: string,
  targetSha: string,
  worktreeRoot: string,
  signal: AbortSignal | undefined,
  fn: (worktreeDir: string) => Promise<T>
): Promise<T> {
  const worktreeDir = resolve(worktreeRoot, sanitizeWorktreeKey(jobKey));
  const prev = worktreeQueues.get(worktreeDir) ?? Promise.resolve();

  const runTask = async (): Promise<T> => {
    let valid = false;
    if (existsSync(worktreeDir)) {
      const check = await runGit(worktreeDir, ["rev-parse", "--is-inside-work-tree"], signal);
      valid = check.exitCode === 0 && check.stdout.trim() === "true";
    }

    if (!valid) {
      mkdirSync(worktreeRoot, { recursive: true });
      if (existsSync(worktreeDir)) {
        rmSync(worktreeDir, { recursive: true, force: true });
      }
      await runGit(repoPath, ["worktree", "prune"], signal);
      const addRes = await runGit(
        repoPath,
        ["worktree", "add", "--detach", worktreeDir, targetSha],
        signal,
        WORKTREE_ADD_TIMEOUT_MS
      );
      if (addRes.exitCode !== 0) {
        throw new Error(
          `git worktree add failed for ${targetSha}: ${addRes.stderr.trim() || addRes.stdout.trim()}`
        );
      }
    } else {
      const checkoutRes = await runGit(
        worktreeDir,
        ["checkout", "--detach", "--force", targetSha],
        signal,
        WORKTREE_CHECKOUT_TIMEOUT_MS
      );
      if (checkoutRes.exitCode !== 0) {
        throw new Error(
          `git checkout failed for ${targetSha}: ${checkoutRes.stderr.trim() || checkoutRes.stdout.trim()}`
        );
      }
      await runGit(worktreeDir, ["clean", "-fd"], signal, WORKTREE_CHECKOUT_TIMEOUT_MS);
    }

    return await fn(worktreeDir);
  };

  const task = prev.catch(() => undefined).then(runTask);
  worktreeQueues.set(worktreeDir, task);
  task
    .finally(() => {
      if (worktreeQueues.get(worktreeDir) === task) {
        worktreeQueues.delete(worktreeDir);
      }
    })
    .catch(() => undefined);

  return task;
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
        ? "## 核心 Diff（超出长度限制已截断，必要时请用 `Read` / `Grep` 按相对路径查阅完整文件）"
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
    "- **先证伪再上报**：当前工作目录即为本次审查终点版本的只读代码快照。发现疑似问题时，请直接使用 `Read` / `Grep` / `Glob` 按相对路径检查调用方、类型定义、框架约定或配置，确认上游未拦截且并非刻意设计。Grep 请尽量限定在具体业务子目录（如 `model/`、`api/`），避免全仓无边界扫描；不要尝试执行命令行/git。查证后仍无法确认为真缺陷的，**一律不报**。",
    "- **收束查证范围**：仅在当前工作目录内围绕 diff 涉及的类、方法与直接调用方做查证，确认后立即收束给出结论；不要尝试访问当前仓库之外的其他目录或环境仓库，也不要读取 `.git` 内部文件或泛搜整仓无关文档。",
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
  readonly worktreeRoot?: string;
  readonly workdayCalendar?: Pick<CnWorkdayCalendar, "previousWorkday">;
  readonly onPrepared?: (data: CodeReviewPreparedData) => void;
}

export interface RunCodeReviewOptions {
  readonly agent: AgentBridge;
  readonly jobKey: string;
  readonly runId: string;
  readonly timeZone?: string;
  readonly lastReviewedSha?: string;
  readonly onUpdateState?: (state: CodeReviewState) => void;
  readonly signal?: AbortSignal;
  readonly clock?: () => number;
  readonly skipFetch?: boolean;
  readonly date?: string;
  readonly range?: string;
  readonly worktreeRoot?: string;
  readonly workdaysOnly?: boolean;
  readonly workdayCalendar?: Pick<CnWorkdayCalendar, "previousWorkday">;
  readonly onPrepared?: (data: CodeReviewPreparedData) => void;
}

export async function runCodeReview(
  config: CodeReviewTaskConfig,
  options: RunCodeReviewOptions
): Promise<TaskExecutionResult> {
  const clock = options.clock ?? (() => Date.now());
  const timeZone = options.timeZone ?? DEFAULT_TIMEZONE;
  const isManualOverride = Boolean(options.date?.trim() || options.range?.trim());

  const prepared = await prepareCodeReviewData(config, {
    timeZone,
    lastReviewedSha: options.lastReviewedSha,
    now: clock(),
    signal: options.signal,
    skipFetch: options.skipFetch,
    date: options.date,
    range: options.range,
    workdaysOnly: options.workdaysOnly,
    workdayCalendar: options.workdayCalendar,
  });

  if ("empty" in prepared) {
    if (!isManualOverride && config.rangeMode === "watermark") {
      options.onUpdateState?.({
        lastReviewedSha: prepared.headSha,
        lastReviewedAt: clock(),
      });
    }
    const summary =
      prepared.emptyReason === "excluded_only"
        ? `${config.repoName} (${prepared.rangeLabel}): 变更仅涉及已排除文件，跳过审查`
        : `${config.repoName} (${prepared.rangeLabel}): 无新增提交`;
    if (!config.notifyOnEmpty) {
      return { silent: true, summary };
    }
    return {
      output: `### 代码审查 · ${config.repoName}\n- 分支：\`${config.remote}/${config.branch}\`\n- 范围：\`${prepared.rangeLabel}\`\n- 结果：${prepared.emptyReason === "excluded_only" ? "变更仅涉及已排除文件" : "无新增提交"}，跳过本次审查。`,
      summary,
    };
  }

  options.onPrepared?.(prepared);

  const prompt = buildCodeReviewPrompt(config, prepared);
  const worktreeRoot = options.worktreeRoot ?? DEFAULT_WORKTREE_ROOT;
  const report = await withPersistentWorktree(
    config.repoPath,
    options.jobKey,
    prepared.targetSha,
    worktreeRoot,
    options.signal,
    (worktreeDir) =>
      options.agent.ask(`code-review-${options.jobKey}-${options.runId}`, prompt, {
        ephemeral: true,
        cwd: worktreeDir,
        allowedTools: CODE_REVIEW_ALLOWED_TOOLS,
        signal: options.signal,
      })
  );

  if (!isManualOverride && config.rangeMode === "watermark") {
    options.onUpdateState?.({
      lastReviewedSha: prepared.headSha,
      lastReviewedAt: clock(),
    });
  }

  if (isNoCriticalIssuesReport(report)) {
    const summary = `${config.repoName} (${prepared.rangeLabel}): 审查完成，未发现严重问题`;
    return {
      output: `✅ 代码审查 · ${config.repoName} (\`${prepared.rangeLabel}\`)：审查完成，未发现严重问题`,
      summary,
    };
  }

  const header = `### 代码审查风险提示 · ${config.repoName} (\`${config.remote}/${config.branch}\`)\n> 范围：\`${prepared.rangeLabel}\``;
  const output = report.startsWith("###") ? report : `${header}\n\n${report}`;
  return {
    output,
    summary: `${config.repoName} (${prepared.rangeLabel}): 审查完成，发现潜在严重问题`,
  };
}

export function createCodeReviewHandler(options: CodeReviewHandlerOptions): TaskHandler<CodeReviewTaskConfig> {
  return {
    type: "code_review",
    validateConfig: validateCodeReviewConfig,
    async execute(config: CodeReviewTaskConfig, ctx: TaskExecutionContext): Promise<TaskExecutionResult> {
      const timeZone = ctx.job.schedule.type === "cron" ? ctx.job.schedule.timezone : DEFAULT_TIMEZONE;
      const workdaysOnly = ctx.job.schedule.type === "cron" && Boolean(ctx.job.schedule.workdaysOnly);
      const state = ctx.getState<CodeReviewState>();
      return await runCodeReview(config, {
        agent: options.agent,
        jobKey: ctx.job.id,
        runId: ctx.run.id,
        timeZone,
        lastReviewedSha: state?.lastReviewedSha,
        onUpdateState: (next) => ctx.setState<CodeReviewState>(next),
        signal: ctx.signal,
        clock: options.clock,
        skipFetch: options.skipFetch,
        date: options.date,
        range: options.range,
        worktreeRoot: options.worktreeRoot,
        workdaysOnly,
        workdayCalendar: options.workdayCalendar,
        onPrepared: options.onPrepared,
      });
    },
  };
}

export interface CodeReviewToolTarget {
  readonly id: string;
  readonly name: string;
  readonly config: CodeReviewTaskConfig;
  readonly timeZone?: string;
  readonly timeoutMs?: number;
}

export interface CodeReviewToolOptions {
  readonly agent: AgentBridge;
  readonly targets: readonly CodeReviewToolTarget[];
  readonly clock?: () => number;
  readonly skipFetch?: boolean;
  readonly worktreeRoot?: string;
}

function matchReviewTarget(
  targets: readonly CodeReviewToolTarget[],
  query?: string
): CodeReviewToolTarget | undefined {
  const q = query?.trim().toLowerCase();
  if (!q) {
    return targets.length === 1 ? targets[0] : undefined;
  }
  const exact = targets.find(
    (t) =>
      t.id.toLowerCase() === q ||
      t.config.repoName.toLowerCase() === q ||
      t.name.toLowerCase() === q
  );
  if (exact) return exact;
  return targets.find(
    (t) =>
      t.id.toLowerCase().includes(q) ||
      t.config.repoName.toLowerCase().includes(q) ||
      t.name.toLowerCase().includes(q)
  );
}

/**
 * Create an async chat MCP tool (`run_code_review`) that invokes the same deterministic
 * `code_review` pipeline on demand without touching scheduled job watermarks.
 */
export function createCodeReviewTool(options: CodeReviewToolOptions): McpToolDefinition {
  const clock = options.clock ?? (() => Date.now());
  const activeRuns = new Set<string>();
  const repoSummary = options.targets
    .map((t) => `"${t.config.repoName}" (id: ${t.id})`)
    .join(", ");

  return {
    name: "run_code_review",
    scopes: ["chat"],
    description:
      `Submit an on-demand read-only code review for critical production defects in a configured backend repository. Available repositories: ${repoSummary}. Automatically fetches the remote branch and runs in the background without modifying scheduled job watermarks. Defaults to yesterday's commits when neither date nor range is provided.`,
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          description: `Repository name or id to review (${options.targets.map((t) => t.config.repoName).join(" / ")}). Optional if only one repository is configured.`,
        },
        date: {
          type: "string",
          description: "Optional calendar date in YYYY-MM-DD format (e.g. 2026-12-28). Defaults to yesterday.",
        },
        range: {
          type: "string",
          description: "Optional git commit range (e.g. origin/main~5..origin/main) or single commit hash.",
        },
      },
      additionalProperties: false,
    },
    handler: (args, turnCtx) => {
      if (!turnCtx?.onProgress) {
        return "当前会话不支持异步推送结果，无法发起后台代码审查。";
      }

      const repoArg = typeof args.repo === "string" ? args.repo : undefined;
      const target = matchReviewTarget(options.targets, repoArg);
      if (!target) {
        const available = options.targets.map((t) => `${t.config.repoName} (${t.id})`).join("、");
        return repoArg
          ? `未找到匹配的代码审查仓库「${repoArg}」。可选仓库：${available}`
          : `请指定要审查的仓库。可选仓库：${available}`;
      }

      const timeZone = target.timeZone ?? DEFAULT_TIMEZONE;
      const rawRange = typeof args.range === "string" && args.range.trim() ? args.range.trim() : undefined;
      const rawDate = typeof args.date === "string" && args.date.trim() ? args.date.trim() : undefined;
      let effectiveDate = rawDate;
      let rangeLabel: string;

      if (rawRange) {
        rangeLabel = rawRange;
      } else {
        try {
          const win = rawDate
            ? getDateWindow(rawDate, timeZone)
            : getYesterdayWindow(clock(), timeZone);
          effectiveDate = win.label;
          rangeLabel = win.label;
        } catch (err) {
          return `参数错误：${err instanceof Error ? err.message : String(err)}`;
        }
      }

      const runKey = `${turnCtx.sessionId}:${target.id}`;
      if (activeRuns.has(runKey)) {
        return `「${target.config.repoName}」当前已有一项代码审查在后台运行中，请等待完成后再发起。`;
      }
      activeRuns.add(runKey);

      const onProgress = turnCtx.onProgress;
      const timeoutMs = target.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
      const controller = new AbortController();
      let timedOut = false;
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              controller.abort();
            }, timeoutMs)
          : undefined;

      void runCodeReview(target.config, {
        agent: options.agent,
        jobKey: target.id,
        runId: `chat_${clock()}`,
        timeZone,
        signal: controller.signal,
        clock: options.clock,
        skipFetch: options.skipFetch,
        date: rawRange ? undefined : effectiveDate,
        range: rawRange,
        worktreeRoot: options.worktreeRoot,
      })
        .then(async (result) => {
          if (result.silent || !result.output) {
            await onProgress(
              `✅ ${result.summary ?? `${target.config.repoName} (${rangeLabel}): 未发现严重问题`}`
            );
            return;
          }
          await onProgress(result.output);
        })
        .catch(async (err) => {
          const reason = timedOut
            ? `执行超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`
            : err instanceof Error
              ? err.message
              : String(err);
          console.error(`[CodeReviewTool] failed for ${target.id} (${rangeLabel}):`, err);
          try {
            await onProgress(`⚠️ 代码审查「${target.config.repoName} (${rangeLabel})」失败：${reason}`);
          } catch (notifyErr) {
            console.error(`[CodeReviewTool] failed to notify error for ${target.id}:`, notifyErr);
          }
        })
        .finally(() => {
          if (timer) clearTimeout(timer);
          activeRuns.delete(runKey);
        });

      return `已受理：正在后台拉取并审查「${target.config.repoName}」(${rangeLabel}) 的提交是否存在严重缺陷，完成后会直接推送结果。请先简短告知用户正在审查中。`;
    },
  };
}
