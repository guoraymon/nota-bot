import { resolve } from "node:path";
import { ClaudeBridge } from "../src/claude-bridge";
import { loadConfig } from "../src/config";
import { OutboundDeliveryRegistry } from "../src/delivery";
import { startDingTalkBot } from "../src/dingtalk";
import { SafetyGuard } from "../src/safety";
import { HYBRID_SUBTASK_PROMPT } from "../src/prompts";
import { ScheduleStore } from "../src/scheduler/store";
import { DEFAULT_TIMEZONE } from "../src/scheduler/rules";
import {
  runCodeReview,
  validateCodeReviewConfig,
  type CodeReviewState,
} from "../src/tasks/code-review";

const args = process.argv.slice(2);
const readFlagValue = (flag: string): string | undefined => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
};

const dryRun = args.includes("--dry-run");
const verbose = args.includes("--verbose");
const targetJobId = readFlagValue("--job");
const dateOverride = readFlagValue("--date");
const rangeOverride = readFlagValue("--range");
const isManualOverride = Boolean(dateOverride || rangeOverride);

const config = await loadConfig();
const reviewSpecs = (config.schedules ?? []).filter((s) => s.type === "code_review");
if (reviewSpecs.length === 0) {
  console.error("No code_review schedule found in config.json.");
  process.exit(1);
}

const spec = targetJobId
  ? reviewSpecs.find((s) => s.id === targetJobId)
  : reviewSpecs[0];

if (!spec) {
  console.error(`code_review schedule not found: ${targetJobId}`);
  process.exit(1);
}

const reviewCfg = validateCodeReviewConfig(spec.config);
const safety = await SafetyGuard.create(config.safety);
const contextFiles: string[] = [];
for (const filePath of config.contextFiles ?? []) {
  const absPath = resolve(filePath);
  if (await Bun.file(absPath).exists()) {
    contextFiles.push(absPath);
  }
}
const allowedPaths = Array.from(new Set([...(config.allowedPaths ?? []), reviewCfg.repoPath]));

const claude = new ClaudeBridge({
  bin: config.claude?.bin || process.env.CLAUDE_BIN,
  cwd: config.claude?.cwd || process.env.CLAUDE_CWD,
  model: config.claude?.model || process.env.CLAUDE_MODEL,
  contextFiles,
  allowedPaths,
  allowedTools: config.claude?.allowedTools,
  denyPatterns: config.claude?.denyPatterns,
  timeoutMs: spec.timeoutMs ?? config.claude?.timeoutMs,
  maxTurns: config.claude?.maxTurns,
  safety,
  workspacePrompt: HYBRID_SUBTASK_PROMPT,
});

const store = new ScheduleStore();
const existingJob = store.getJob(spec.id);
const state = existingJob?.stateData as CodeReviewState | undefined;
const timeZone = spec.schedule.type === "cron" ? spec.schedule.timezone : DEFAULT_TIMEZONE;

try {
  const flags = [
    dryRun ? "dry-run" : "",
    dateOverride ? `date=${dateOverride}` : "",
    rangeOverride ? `range=${rangeOverride}` : "",
  ]
    .filter(Boolean)
    .join(", ");
  const startedAt = Date.now();
  console.log(`[review] running "${spec.name}" (${spec.id})${flags ? ` [${flags}]` : ""}...`);
  const result = await runCodeReview(reviewCfg, {
    agent: claude,
    jobKey: spec.id,
    runId: `manual_${Date.now()}`,
    timeZone,
    lastReviewedSha: state?.lastReviewedSha,
    onUpdateState: (val) => {
      if (!dryRun && !isManualOverride && existingJob) {
        store.updateJobStateData(spec.id, val);
      }
    },
    date: dateOverride,
    range: rangeOverride,
    onPrepared: verbose
      ? (data) => {
          console.log(`[review] range: ${data.rangeLabel} (${data.commits.length} commit(s), target=${data.targetSha.slice(0, 10)})`);
          for (const c of data.commits) {
            console.log(`  - ${c.shortHash} ${c.subject} (${c.author}, ${c.date})`);
          }
          if (data.stat) {
            console.log("[review] stat:\n" + data.stat);
          }
          const diffBytes = Buffer.byteLength(data.diff, "utf8");
          console.log(`[review] diff size: ${diffBytes} bytes${data.diffTruncated ? " (truncated)" : ""}`);
        }
      : undefined,
  });
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);

  if (result.silent || !result.output) {
    console.log(`[review] silent (${elapsedSec}s): ${result.summary ?? "no new commits"}`);
    process.exit(0);
  }

  console.log(`\n${result.output}\n`);
  console.log(`[review] done in ${elapsedSec}s`);

  if (dryRun) {
    console.log("[review] dry-run complete (skipped delivery and watermark update).");
    process.exit(0);
  }

  const delivery = new OutboundDeliveryRegistry();
  const stoppers: Array<() => void> = [];
  for (const ch of config.channels) {
    if (!ch.enabled || ch.type !== "dingtalk") continue;
    const key = ch.name ?? ch.id;
    const bot = await startDingTalkBot({
      clientId: ch.id,
      clientSecret: ch.secret,
      channelKey: key,
      agent: claude,
    });
    stoppers.push(() => bot.stop());
    delivery.register("dingtalk", key, {
      send: (target, content) =>
        bot.sendProactive(target as Extract<typeof target, { channel: "dingtalk" }>, content),
    });
  }

  const results = await delivery.sendAll(spec.targets, result.output);
  for (const r of results) {
    console.log(`[review] delivery -> ${r.ok ? "OK" : `FAILED (${r.error})`}`);
  }
  for (const stop of stoppers) stop();
} finally {
  store.close();
}
