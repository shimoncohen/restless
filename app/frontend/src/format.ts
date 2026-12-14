import type { GoalName } from './api';

export const NONE = '–';

export function formatDuration(totalSec: number): string {
  const sec = Math.max(0, Math.round(totalSec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export function formatMs(ms: number | null | undefined): string {
  if (ms == null) return NONE;
  return `${ms < 10 ? ms.toFixed(2) : ms.toFixed(0)} ms`;
}

export function formatPercent(fraction: number | null | undefined): string {
  if (fraction == null) return NONE;
  return `${Number((fraction * 100).toFixed(2))}%`;
}

export function formatRate(perSec: number | null | undefined): string {
  return perSec == null ? NONE : `${perSec.toFixed(1)} req/s`;
}

export function peakNote(perSec: number | null | undefined): string | undefined {
  return perSec == null ? undefined : `peak ${formatRate(perSec)}`;
}

/** The notes that exist, with a dot between them; undefined when there are none. */
export function joinNotes<T>(...notes: (T | undefined)[]): (T | string)[] | undefined {
  const present = notes.filter((n): n is T => n !== undefined);
  return present.length === 0 ? undefined : present.flatMap((n, i) => (i === 0 ? [n] : [' · ', n]));
}

export const GOAL_LABELS: Record<GoalName, string> = {
  p95Ms: 'p95 latency',
  p99Ms: 'p99 latency',
  errorRate: 'Error rate',
  minRate: 'Minimum rate',
  checkRate: 'Check pass rate',
};

/** Whether a goal is a ceiling the actual must stay under, or a floor it must reach. */
export const GOAL_SIGN: Record<GoalName, string> = { p95Ms: '≤', p99Ms: '≤', errorRate: '≤', minRate: '≥', checkRate: '≥' };

export function formatGoalValue(goal: GoalName, value: number | null | undefined): string {
  switch (goal) {
    case 'p95Ms':
    case 'p99Ms':
      return formatMs(value);
    case 'minRate':
      return formatRate(value);
    default:
      return formatPercent(value);
  }
}

export function formatDateTime(iso: string | null | undefined): string {
  return iso ? new Date(iso).toLocaleString() : NONE;
}

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

export function formatCount(n: number): string {
  return new Intl.NumberFormat('en').format(n);
}

export function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${Number(value.toFixed(unit === 0 ? 0 : 1))} ${BYTE_UNITS[unit]}`;
}

/** Service request rates run well below 1 req/s, where one decimal would show 0. */
export function formatPerSec(rate: number): string {
  return `${rate >= 10 ? rate.toFixed(0) : Number(rate.toPrecision(2))}/s`;
}
