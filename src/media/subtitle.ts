import { runMediaProcess } from "./ffmpeg";
import { formatClockTime } from "./types";

export const VIDEO_SUBTITLE_MAX_CHARS = 4_000;

export const TEXT_SUBTITLE_CODECS: ReadonlySet<string> = new Set([
  "subrip",
  "srt",
  "ass",
  "ssa",
  "mov_text",
  "webvtt",
  "text",
]);

function parseSrtTimestamp(raw: string): number {
  const parts = raw.trim().split(" ")[0]?.replace(",", ".").split(":");
  if (!parts || parts.length !== 3) return 0;
  const hours = Number(parts[0]);
  const minutes = Number(parts[1]);
  const seconds = Number(parts[2]);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) {
    return 0;
  }
  return Math.max(0, hours * 3600 + minutes * 60 + seconds);
}

export function parseSrtToCompactText(
  srt: string,
  maxChars = VIDEO_SUBTITLE_MAX_CHARS
): string | undefined {
  const normalized = srt.replace(/\r/g, "").trim();
  if (!normalized) return undefined;

  const lines: string[] = [];
  let lastText = "";

  for (const block of normalized.split(/\n{2,}/)) {
    const rawLines = block.trim().split("\n");
    const timingIdx = rawLines.findIndex((line) => line.includes("-->"));
    if (timingIdx < 0) continue;
    const startRaw = rawLines[timingIdx]!.split("-->")[0] ?? "";
    const text = rawLines
      .slice(timingIdx + 1)
      .join(" ")
      .replace(/<[^>]+>|\{\\[^}]*\}/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!text || text === lastText) continue;
    lastText = text;
    lines.push(`[${formatClockTime(parseSrtTimestamp(startRaw))}] ${text}`);
  }

  if (lines.length === 0) return undefined;
  const full = lines.join("\n");
  if (full.length <= maxChars) return full;
  const suffix = "…（字幕较长已截断）";
  return `${full.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`;
}

export async function extractEmbeddedSubtitle(
  ffmpegBin: string,
  filePath: string,
  timeoutMs: number
): Promise<string | undefined> {
  try {
    const { stdout, exitCode, timedOut } = await runMediaProcess(
      [ffmpegBin, "-v", "error", "-i", filePath, "-map", "0:s:0", "-f", "srt", "-"],
      timeoutMs,
      { captureStdout: true }
    );
    if (timedOut || exitCode !== 0 || !stdout.trim()) {
      return undefined;
    }
    return parseSrtToCompactText(stdout);
  } catch {
    return undefined;
  }
}
