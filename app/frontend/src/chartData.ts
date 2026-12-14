import type { Series } from './api';

export interface ChartSeries {
  label: string;
  data: (number | null)[];
  dashed?: boolean;
}

export interface ChartData {
  times: Date[];
  rate: ChartSeries[];
  p95: ChartSeries[];
  errors: ChartSeries[];
}

/** Puts every item on one shared time axis; an item with no point in a bucket gets null there. */
export function toChartData(series: Series[], labelOf: (item: number | null) => string): ChartData {
  const stamps = [...new Set(series.flatMap((s) => s.points.map((p) => Date.parse(p.t))))].sort((a, b) => a - b);
  const build = (pick: (p: Series['points'][number]) => number | null): ChartSeries[] =>
    series.map((s) => {
      const byTime = new Map(s.points.map((p) => [Date.parse(p.t), pick(p)]));
      return { label: labelOf(s.item), data: stamps.map((t) => byTime.get(t) ?? null) };
    });
  return {
    times: stamps.map((t) => new Date(t)),
    rate: build((p) => p.rate),
    p95: build((p) => p.p95Ms),
    errors: build((p) => p.errors),
  };
}
