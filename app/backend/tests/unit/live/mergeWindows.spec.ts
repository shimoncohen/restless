import { describe, it, expect } from 'vitest';
import type { PodWindow, SeriesValues } from '@src/live/models/dashboardStream';
import { mergeWindows } from '@src/live/models/mergeWindows';

const series = (over: Partial<SeriesValues> = {}): SeriesValues => ({
  requests: 10,
  rate: 5,
  failed: 1,
  p95Ms: 20,
  p99Ms: 30,
  checksRate: 1,
  ...over,
});
const podWindow = (run: Partial<SeriesValues>, items: Record<number, Partial<SeriesValues>> = {}): PodWindow => ({
  at: 1000,
  periodMs: 2000,
  run: series(run),
  items: new Map(Object.entries(items).map(([i, s]) => [Number(i), series(s)])),
});

describe('mergeWindows', () => {
  it('should sum counts, failed requests and rates, and take the worst pod percentiles', () => {
    const [run] = mergeWindows(2000, [
      podWindow({ requests: 10, failed: 1, rate: 5, p95Ms: 20, p99Ms: 90 }),
      podWindow({ requests: 30, failed: 4, rate: 15, p95Ms: 50, p99Ms: 60 }),
    ]);

    expect(run).toEqual({ at: 2000, item: null, requests: 40, failed: 5, rate: 20, p95Ms: 50, p99Ms: 90, checksRate: 1, pods: 2 });
  });

  it('should return the whole run first and then each item in order, summing only the pods that have it', () => {
    const merged = mergeWindows(2000, [podWindow({}, { 1: { requests: 4 }, 0: { requests: 6 } }), podWindow({}, { 1: { requests: 5 } })]);

    expect(merged.map((w) => [w.item, w.requests, w.pods])).toEqual([
      [null, 20, 2],
      [0, 6, 1],
      [1, 9, 2],
    ]);
  });

  it('should ignore a pod without samples when taking percentiles, and give null when no pod has any', () => {
    const [a] = mergeWindows(2000, [podWindow({ p95Ms: null, p99Ms: null }), podWindow({ p95Ms: 7, p99Ms: 8 })]);
    const [b] = mergeWindows(2000, [podWindow({ p95Ms: null, p99Ms: null })]);

    expect(a).toMatchObject({ p95Ms: 7, p99Ms: 8 });
    expect(b).toMatchObject({ p95Ms: null, p99Ms: null });
  });

  it('should weigh the check rate by requests, and ignore a pod without checks', () => {
    const [weighted] = mergeWindows(2000, [podWindow({ requests: 10, checksRate: 1 }), podWindow({ requests: 30, checksRate: 0.6 })]);
    const [skipped] = mergeWindows(2000, [podWindow({ checksRate: null }), podWindow({ checksRate: 0.5 })]);
    const [none] = mergeWindows(2000, [podWindow({ checksRate: null })]);

    expect(weighted?.checksRate).toBeCloseTo(0.7);
    expect(skipped?.checksRate).toBe(0.5);
    expect(none?.checksRate).toBeNull();
  });

  it('should average the check rate when no pod made a request', () => {
    const [run] = mergeWindows(2000, [podWindow({ requests: 0, checksRate: 1 }), podWindow({ requests: 0, checksRate: 0 })]);

    expect(run?.checksRate).toBe(0.5);
  });
});
