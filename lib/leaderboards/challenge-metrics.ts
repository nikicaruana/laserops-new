/**
 * lib/leaderboards/challenge-metrics.ts
 * --------------------------------------------------------------------
 * Display formatting for challenge metric values. Pure and client-safe.
 */

/** Seconds -> "2h 05m", "14m 09s" or "42s". */
export function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  if (h > 0) return `${h}h ${pad(m)}m`;
  if (m > 0) return `${m}m ${pad(s % 60)}s`;
  return `${s}s`;
}

/** Format a challenge value for display: durations for time, else a number. */
export function formatChallengeValue(metric: string, value: number): string {
  if (metric === "Capture_Time") return formatDuration(value);
  return Number.isInteger(value) ? value.toLocaleString("en-US") : value.toFixed(2);
}
