import type { TargetMetrics } from './api';
import type { ChartSeries } from './chartData';
import { formatBytes, formatMs, formatPerSec } from './format';

type Metric = TargetMetrics['series'][number];

export interface ServiceRow {
  title: string;
  times: Date[];
  series: ChartSeries[];
  format: (v: number) => string;
  zeroNote?: string;
  note?: string;
}

export interface PodRows {
  pod: string;
  rows: ServiceRow[];
}

export interface ServiceCard {
  target: string;
  status: TargetMetrics['status'];
  statusText: string | null;
  restarts: string | null;
  retry: boolean;
  rows: ServiceRow[];
  pods: PodRows[];
}

const MS_PER_SEC = 1000;

type Usage = 'cpu' | 'memory';
type Limit = 'cpuLimit' | 'memoryLimit';

const USAGE: Record<Usage, { title: string; podTitle: string; limit: Limit; format: (v: number) => string }> = {
  cpu: { title: 'CPU per pod, average', podTitle: 'CPU, cores', limit: 'cpuLimit', format: (v) => `${Number(v.toPrecision(2))} cores` },
  memory: { title: 'Memory per pod, average', podTitle: 'Memory', limit: 'memoryLimit', format: formatBytes },
};

const ROWS: Record<Exclude<Metric['name'], Usage | Limit>, { title: string; format: (v: number) => string; zeroNote?: string }> = {
  p95Ms: { title: 'p95 latency', format: formatMs },
  rate: { title: 'Requests, req/s', format: formatPerSec },
  errors5xx: { title: '5xx, req/s', format: formatPerSec, zeroNote: 'None' },
};

function statusText(status: TargetMetrics['status'], message: string | null): string | null {
  switch (status) {
    case 'ok':
      return null;
    case 'partial':
      return `Not every series was reported${message ? `: ${message}` : ''}.`;
    case 'notReported':
      return 'The service reports no metrics, so there are none to show.';
    case 'notScanned':
      return 'This target is not a Service found by a scan, so its pods are unknown.';
    case 'notConfigured':
      return 'This environment has no Prometheus address, so service metrics were not copied.';
    case 'unavailable':
      return `Prometheus could not be asked${message ? ` (${message})` : ''}. Retry to copy them again.`;
    case 'notCopied':
      return 'Service metrics were not copied for this run.';
    case 'pending':
      return 'Not copied yet: service metrics are copied shortly after the run ends.';
  }
}

function restartsText(m: TargetMetrics): string | null {
  if (m.restarts !== null) return `${m.restarts} ${m.restarts === 1 ? 'restart' : 'restarts'} during the run`;
  return m.status === 'ok' || m.status === 'partial' ? 'Restarts not reported' : null;
}

const timesOf = (m: Metric): Date[] => m.points.map((p) => new Date((p[0] ?? 0) * MS_PER_SEC));

/** The peak is measured against the limit at the moment of the peak, so a limit that changed during the run is not misread. */
function limitNote(usage: Metric, limit: Metric | undefined): string {
  const peak = usage.points.reduce<[number, number] | undefined>((best, p) => (best === undefined || (p[1] ?? 0) > (best[1] ?? 0) ? [p[0] ?? 0, p[1] ?? 0] : best), undefined);
  const at = limit?.points.find((p) => p[0] === peak?.[0])?.[1];
  return peak === undefined || !at ? 'no limit' : `peak ${Math.round((peak[1] / at) * 100)}% of limit`;
}

function usageRow(name: Usage, title: string, usage: Metric, limit: Metric | undefined): ServiceRow {
  const { format } = USAGE[name];
  const byTime = new Map((limit?.points ?? []).map((p) => [p[0], p[1]]));
  return {
    title,
    format,
    times: timesOf(usage),
    series: [
      { label: title, data: usage.points.map((p) => p[1] ?? null) },
      ...(limit ? [{ label: 'Limit', data: usage.points.map((p) => byTime.get(p[0]) ?? null), dashed: true }] : []),
    ],
    note: limitNote(usage, limit),
  };
}

export function serviceCards(metrics: TargetMetrics[]): ServiceCard[] {
  return metrics.map((m) => ({
    target: m.target,
    status: m.status,
    statusText: statusText(m.status, m.message),
    restarts: restartsText(m),
    retry: m.status === 'unavailable',
    rows: m.series.flatMap((s) => {
      if (s.name === 'cpuLimit' || s.name === 'memoryLimit') return [];
      if (s.name === 'cpu' || s.name === 'memory') {
        const { title, limit } = USAGE[s.name];
        return [usageRow(s.name, title, s, m.series.find((l) => l.name === limit))];
      }
      return [{ ...ROWS[s.name], times: timesOf(s), series: [{ label: ROWS[s.name].title, data: s.points.map((p) => p[1] ?? null) }] }];
    }),
    pods: m.pods.map((p) => ({
      pod: p.pod,
      rows: (['cpu', 'memory'] as const).flatMap((name) => {
        const usage = p.series.find((s) => s.name === name);
        return usage ? [usageRow(name, USAGE[name].podTitle, usage, p.series.find((s) => s.name === USAGE[name].limit))] : [];
      }),
    })).filter((p) => p.rows.length > 0),
  }));
}

export const hasPending = (metrics: TargetMetrics[]): boolean => metrics.some((m) => m.status === 'pending');
