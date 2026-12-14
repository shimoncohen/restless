import { describe, expect, it } from 'vitest';
import { toChartData } from './chartData';

const point = (t: string, rate: number): { t: string; rate: number; errors: number; p95Ms: number | null } => ({ t, rate, errors: 0, p95Ms: rate });

describe('toChartData', () => {
  it('should align items on one sorted time axis with null for a missing bucket', () => {
    const data = toChartData(
      [
        { item: 0, points: [point('2026-11-17T10:00:05.000Z', 2), point('2026-11-17T10:00:00.000Z', 1)] },
        { item: null, points: [point('2026-11-17T10:00:05.000Z', 9)] },
      ],
      (item) => (item === null ? 'Overall' : `Item ${item + 1}`)
    );

    expect(data.times.map((t) => t.toISOString())).toEqual(['2026-11-17T10:00:00.000Z', '2026-11-17T10:00:05.000Z']);
    expect(data.rate).toEqual([
      { label: 'Item 1', data: [1, 2] },
      { label: 'Overall', data: [null, 9] },
    ]);
  });

  it('should give no axis for no series', () => {
    expect(toChartData([], () => '').times).toEqual([]);
  });
});
