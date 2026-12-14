/* eslint-disable @typescript-eslint/naming-convention */
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { DashboardDecoder, type StreamEvent } from '@src/live/models/dashboardStream';

const fixture = readFileSync('tests/fixtures/live/two-item.events.txt', 'utf8');

const decodeAll = (text: string, chunk = text.length): StreamEvent[] => {
  const decoder = new DashboardDecoder();
  const out: StreamEvent[] = [];
  for (let i = 0; i < text.length; i += chunk) out.push(...decoder.push(text.slice(i, i + chunk)));

  return out;
};

const windows = (events: StreamEvent[]) => events.flatMap((e) => (e.kind === 'window' ? [e.window] : []));

const AGGREGATES = { counter: ['count', 'rate'], gauge: ['value'], rate: ['rate'], trend: ['avg', 'max', 'med', 'min', 'p(90)', 'p(95)', 'p(99)'] };
const event = (id: number, name: string, data: unknown): string => `id: ${id}\ndata: ${JSON.stringify(data)}\nevent: ${name}\n\n`;
const param = event(1, 'param', { period: 2000, aggregates: AGGREGATES });
const counter = { type: 'counter' };
const rate = { type: 'rate' };
const trend = { type: 'trend', contains: 'time' };
const base = { load_checks: rate, load_duration: trend, load_failed: rate, load_requests: counter, time: { type: 'gauge' } };
const TREND = [1, 9, 2, 0.5, 4, 5, 6];

describe('DashboardDecoder', () => {
  const events = decodeAll(fixture);

  it('should turn a real two-item stream into one window per snapshot, ignoring the cumulative events', () => {
    const all = windows(events);

    expect(all).toHaveLength(21);
    expect(all[0]?.at).toBe(1_796_049_905_762);
    expect(all.at(-1)?.at).toBe(1_796_049_945_762);
    expect(all.every((w) => w.periodMs === 2000)).toBe(true);
  });

  it('should read the whole run and each item from a window', () => {
    const load = windows(events)[7];

    expect(load?.run).toEqual({ requests: 6, rate: 3, failed: 0, p95Ms: 51.449, p99Ms: 51.475, checksRate: 1 });
    expect(load?.items.get(1)).toEqual({ requests: 2, rate: 1, failed: 0, p95Ms: 51.475, p99Ms: 51.48, checksRate: 1 });
    expect(load?.items.get(0)).toMatchObject({ requests: 4, rate: 2 });
    expect([...(load?.items.keys() ?? [])].sort((a, b) => a - b)).toEqual([0, 1]);
  });

  it('should leave the setup requests of a real stream out of the run-wide series, which counts the items together', () => {
    const all = windows(events);
    const setup = all.slice(0, 6);
    const load = all.slice(6);

    expect(setup.every((w) => w.run.requests === 0 && w.items.size === 0)).toBe(true);
    expect(load.every((w) => w.run.requests === [...w.items.values()].reduce((sum, item) => sum + item.requests, 0))).toBe(true);
    expect(load.every((w) => w.run.requests > 0)).toBe(true);
  });

  it('should build the run-wide series from the load_* metrics and ignore the http_* ones', () => {
    const stream =
      param +
      event(2, 'metric', { ...base, http_reqs: counter, item0_requests: counter }) +
      event(3, 'snapshot', [[99, 9], [4, 2], [1], TREND, [0.5], [10, 5], [1000]]);

    const [w] = windows(decodeAll(stream));

    expect(w?.run).toMatchObject({ requests: 10, rate: 5, failed: 5, p95Ms: 5, checksRate: 1 });
    expect(w?.items.size).toBe(1);
  });

  it('should end the stream on the stop event', () => {
    expect(events.filter((e) => e.kind === 'stop')).toHaveLength(1);
    expect(events.at(-1)).toEqual({ kind: 'stop' });
  });

  it('should decode the same windows when the stream is cut anywhere, even in the middle of an event', () => {
    expect(decodeAll(fixture, 7)).toEqual(events);
    expect(decodeAll(fixture, 1)).toEqual(events);
  });

  it('should re-sort the metric names when a metric appears late, so later snapshots line up', () => {
    const stream =
      param +
      event(2, 'metric', base) +
      event(3, 'snapshot', [[1], TREND, [0], [10, 5], [1000]]) +
      event(4, 'metric', { item0_requests: counter }) +
      // Sorted order is now item0_requests, load_checks, load_duration, load_failed, load_requests, time.
      event(5, 'snapshot', [[4, 2], [1], TREND, [0.5], [10, 5], [3000]]);

    const [a, b] = windows(decodeAll(stream));

    expect(a).toMatchObject({ at: 1000, run: { requests: 10, failed: 0 } });
    expect(a?.items.size).toBe(0);
    expect(b).toMatchObject({ at: 3000, run: { requests: 10, failed: 5 } });
    expect(b?.items.get(0)).toMatchObject({ requests: 4, rate: 2 });
  });

  it('should count an empty value list as no samples', () => {
    const stream = param + event(2, 'metric', base) + event(3, 'snapshot', [[], [], [], [], [1000]]);

    const [w] = windows(decodeAll(stream));

    expect(w?.run).toEqual({ requests: 0, rate: 0, failed: 0, p95Ms: null, p99Ms: null, checksRate: null });
  });

  it('should round the failed count from the failed rate and the request count', () => {
    const stream = param + event(2, 'metric', base) + event(3, 'snapshot', [[1], TREND, [0.33333], [60, 30], [1000]]);

    expect(windows(decodeAll(stream))[0]?.run.failed).toBe(20);
  });

  it('should skip a snapshot that does not match the known metrics', () => {
    const stream = param + event(2, 'metric', base) + event(3, 'snapshot', [[1]]);

    expect(windows(decodeAll(stream))).toEqual([]);
  });

  it('should skip a snapshot that comes before the param event', () => {
    expect(windows(decodeAll(event(2, 'metric', base) + event(3, 'snapshot', [[1], TREND, [0], [10, 5], [1000]])))).toEqual([]);
  });

  it('should ignore a retry line and an unknown event', () => {
    expect(decodeAll(`retry: 5\n\n${event(1, 'something', {})}`)).toEqual([]);
  });
});
