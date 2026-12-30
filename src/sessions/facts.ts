/**
 * Did Windows stop the program (access violation 0xC0000005, .NET 0xE0434352, …) or did it choose its own exit code?
 * 0xFFFFFFFF is what launchers and Task Manager use to close one.
 */
export function crashCode(exitCode: number) {
  const code = exitCode >>> 0;
  return code >= 0x80000000 && code !== 0xffffffff ? `0x${code.toString(16).toUpperCase()}` : null;
}

/** A reported clock is only a jump when it is a real timestamp and far from ours, or behind the previous report. */
export function clockJump(reportedAt: string | null | undefined, now: number, previousReportedMs: number | null) {
  if (reportedAt == null || reportedAt === '') return null;
  const reportedMs = Date.parse(reportedAt);
  if (!Number.isFinite(reportedMs)) return null;
  const skewed = Math.abs(now - reportedMs) > 120_000;
  const backwards = previousReportedMs != null && reportedMs + 2_000 < previousReportedMs;
  if (!skewed && !backwards) return null;
  return { reportedMs, skewed, backwards };
}

/**
 * Seconds missing between two samples of a session that was already running.
 * The first sample of a session is not a gap.
 */
export function metricGapSeconds(previousAt: Date | null, now: Date, runningSince: Date | null) {
  if (!previousAt || !runningSince || previousAt < runningSince) return null;
  const gapMs = now.getTime() - previousAt.getTime();
  if (gapMs <= 90_000) return null;
  return Math.round(gapMs / 1000);
}

/**
 * True only when this game has a known Windows image name and the reported process is a different one.
 * No stored name means we do not guess.
 */
export function gameMismatch(executable: string | null | undefined, processName: string | null | undefined, processPath: string | null | undefined) {
  const want = imageName(executable);
  if (!want) return false;
  const reported = imageName(processName) || imageName(processPath?.split(/[/\\]/).pop());
  if (!reported) return false;
  return reported !== want;
}

function imageName(value: string | null | undefined) {
  const name = value?.trim().toLowerCase() ?? '';
  if (!name) return '';
  return name.endsWith('.exe') ? name.slice(0, -4) : name;
}
