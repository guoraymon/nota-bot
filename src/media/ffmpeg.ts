import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

export function resolveFfprobeBin(
  ffmpegBin: string,
  override?: string | null
): string | null {
  if (override !== undefined) {
    return override;
  }
  if (ffmpegBin.includes("/") || ffmpegBin.includes("\\")) {
    const exeName = process.platform === "win32" ? "ffprobe.exe" : "ffprobe";
    const sibling = join(dirname(ffmpegBin), exeName);
    if (existsSync(sibling)) {
      return sibling;
    }
  }
  return Bun.which("ffprobe");
}

export async function runMediaProcess(
  args: string[],
  timeoutMs: number,
  options?: { captureStdout?: boolean }
): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut: boolean }> {
  const proc = Bun.spawn(args, {
    stdout: options?.captureStdout ? "pipe" : "ignore",
    stderr: "pipe",
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // ignore kill errors
    }
  }, timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      options?.captureStdout ? new Response(proc.stdout).text() : Promise.resolve(""),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

export async function runMediaProcessBinary(
  args: string[],
  timeoutMs: number
): Promise<{ stdout: Uint8Array; stderr: string; exitCode: number; timedOut: boolean }> {
  const proc = Bun.spawn(args, {
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // ignore kill errors
    }
  }, timeoutMs);

  try {
    const [stdoutBuf, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).arrayBuffer(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout: new Uint8Array(stdoutBuf), stderr, exitCode, timedOut };
  } finally {
    clearTimeout(timer);
  }
}
