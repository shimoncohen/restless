import type { PodWindow, SeriesValues } from './dashboardStream';

interface LiveWindow extends SeriesValues {
  at: number;
  item: number | null;
  pods: number;
}

const max = (values: (number | null)[]): number | null => {
  const present = values.filter((v): v is number => v !== null);
  return present.length === 0 ? null : Math.max(...present);
};

// The pods' windows are not aligned to the instant, so the worst pod's percentile stands for the percentile of the merge.
function mergeSeries(at: number, item: number | null, series: SeriesValues[]): LiveWindow {
  const requests = series.reduce((sum, s) => sum + s.requests, 0);
  const withChecks = series.filter((s): s is SeriesValues & { checksRate: number } => s.checksRate !== null);
  const weight = withChecks.reduce((sum, s) => sum + s.requests, 0);
  const checksRate =
    withChecks.length === 0
      ? null
      : weight === 0
        ? withChecks.reduce((sum, s) => sum + s.checksRate, 0) / withChecks.length
        : withChecks.reduce((sum, s) => sum + s.checksRate * s.requests, 0) / weight;
  return {
    at,
    item,
    requests,
    failed: series.reduce((sum, s) => sum + s.failed, 0),
    rate: series.reduce((sum, s) => sum + s.rate, 0),
    p95Ms: max(series.map((s) => s.p95Ms)),
    p99Ms: max(series.map((s) => s.p99Ms)),
    checksRate,
    pods: series.length,
  };
}

function mergeWindows(at: number, windows: PodWindow[]): LiveWindow[] {
  const items = [...new Set(windows.flatMap((w) => [...w.items.keys()]))].sort((a, b) => a - b);
  return [
    mergeSeries(
      at,
      null,
      windows.map((w) => w.run)
    ),
    ...items.map((item) =>
      mergeSeries(
        at,
        item,
        windows.flatMap((w) => w.items.get(item) ?? [])
      )
    ),
  ];
}

export { mergeWindows };
export type { LiveWindow };
