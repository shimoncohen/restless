import { readFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, it, expect } from 'vitest';
import type { Goals, GoalStats, GoalVerdict } from '@src/scenarios/scenarioSource';
import { addSamples, mergeRun, mergeSamplers, type ResultRow, type Samples } from '@src/results/models/merge';

const fixture = (name: string): Buffer => readFileSync(`tests/fixtures/results/${name}`);

// The same rules as scenarios/_lib/goals.js, so these tests do not depend on the scenarios directory.
const judge = (goals: Goals, stats: GoalStats): GoalVerdict[] =>
  Object.entries(goals).map(([goal, target]) => {
    const actual =
      { p95Ms: stats.p95Ms, p99Ms: stats.p99Ms, errorRate: stats.errorRate, minRate: stats.achievedRate, checkRate: stats.checksRate }[goal] ?? null;
    const ok = actual === null || (goal === 'errorRate' ? actual <= target : goal.endsWith('Ms') ? actual < target : actual >= target);
    return { goal, target, actual, ok };
  });

const HEADER = 'metric_name,timestamp,metric_value,check,error,error_code,expected_response,group,method,name,proto,scenario,service,status';
const T0 = 1_794_000_000_000;
const row = (metric: string, ms: number, value: number, scenario: string, ok = true, check = ''): string =>
  `${metric},${T0 + ms},${value.toFixed(6)},${check},,,${ok},,GET,GET /x,HTTP/1.1,${scenario},,200`;
const csv = (...rows: string[]): Buffer => gzipSync([HEADER, ...rows].join('\n') + '\n');

async function load(...files: Buffer[]): Promise<Samples> {
  const samples: Samples = new Map();
  for (const file of files) await addSamples(file, samples);
  return samples;
}

describe('addSamples and mergeRun', () => {
  it("should ignore the live view's per-item metrics, which carry the item's scenario tag", async () => {
    const live = ['item0_duration', 'item0_requests', 'item0_failed', 'item0_checks'].map((metric) => row(metric, 0, 5, 'item0', false));
    const plain = await load(csv(row('http_req_duration', 0, 10, 'item0')));
    const withLive = await load(csv(...live, row('http_req_duration', 0, 10, 'item0')));

    const merge = (samples: Samples) => mergeRun(samples, [{ profile: 'load', goals: {} }], undefined, judge, 10);

    expect(merge(withLive)).toEqual(merge(plain));
    expect(merge(withLive).results[0]).toMatchObject({ requests: 1, errors: 0 });
  });

  it("should compute each item's statistics with k6's percentile method, and the whole run's", async () => {
    // item0: 100 requests of 1 to 100 ms over 9.9 s, the last 5 failed; item1: 2 requests.
    const item0 = Array.from({ length: 100 }, (_, i) => row('http_req_duration', i * 100, i + 1, 'item0', i < 95));
    const samples = await load(
      csv(...item0, row('checks', 0, 1, 'item0'), row('checks', 0, 0, 'item0'), row('dropped_iterations', 0, 3, 'item0')),
      csv(row('http_req_duration', 0, 10, 'item1'), row('http_req_duration', 1000, 30, 'item1'), row('http_req_duration', 0, 999, 'setup'))
    );

    const { results } = mergeRun(
      samples,
      [
        { profile: 'load', goals: {} },
        { profile: 'load', goals: {} },
      ],
      undefined,
      judge,
      10
    );

    expect(results[0]).toEqual({
      item: 0,
      requests: 100,
      errors: 5,
      errorRate: 0.05,
      achievedRate: 10,
      p50Ms: 50.5,
      p90Ms: expect.closeTo(90.1, 9) as number,
      p95Ms: 95.05,
      p99Ms: 99.01,
      maxMs: 100,
      checksRate: 0.5,
      droppedIterations: 3,
      breakpointRate: null,
      goals: [],
    });
    expect(results[1]).toMatchObject({ item: 1, requests: 2, errors: 0, achievedRate: 1, p50Ms: 20, maxMs: 30, checksRate: null });
    expect(results[2]).toMatchObject({ item: null, requests: 102, errors: 5, maxMs: 100, droppedIterations: 3 });
  });

  it('should give an item with no requests empty statistics and fail it', async () => {
    const { results, passed, failures } = mergeRun(await load(csv()), [{ profile: 'load', goals: { p95Ms: 1 } }], undefined, judge, 10);

    expect(results[0]).toEqual({
      item: 0,
      requests: 0,
      errors: 0,
      errorRate: null,
      achievedRate: null,
      p50Ms: null,
      p90Ms: null,
      p95Ms: null,
      p99Ms: null,
      maxMs: null,
      checksRate: null,
      droppedIterations: 0,
      breakpointRate: null,
      goals: [{ goal: 'p95Ms', target: 1, actual: null, ok: true }],
    });
    expect(passed).toBe(false);
    expect(failures).toEqual(['item 0 produced no requests']);
  });

  it('should fail a minRate goal on an item with one request, as its rate cannot be measured', async () => {
    const samples = await load(csv(row('http_req_duration', 0, 10, 'item0')));

    const merged = mergeRun(samples, [{ profile: 'load', goals: { minRate: 5 } }], undefined, judge, 10);

    expect(merged.passed).toBe(false);
    expect(merged.failures).toEqual(['item 0 minRate 5 could not be measured from one request']);
    expect(merged.results[0]?.goals).toEqual([{ goal: 'minRate', target: 5, actual: null, ok: false }]);
  });

  it('should keep judging an item with one request as before when it has no minRate goal', async () => {
    const samples = await load(csv(row('http_req_duration', 0, 10, 'item0')));

    const merged = mergeRun(samples, [{ profile: 'load', goals: { p95Ms: 200 } }], undefined, judge, 10);

    expect(merged.passed).toBe(true);
    expect(merged.failures).toEqual([]);
  });

  it('should judge item and overall goals and name every failed one', async () => {
    const samples = await load(csv(row('http_req_duration', 0, 10, 'item0'), row('http_req_duration', 1000, 300, 'item0', false)));

    const merged = mergeRun(samples, [{ profile: 'load', goals: { p95Ms: 200, errorRate: 0.6 } }], { errorRate: 0.1 }, judge, 10);

    expect(merged.passed).toBe(false);
    expect(merged.failures).toEqual(['item 0 p95Ms was 285.5, goal 200', 'overall errorRate was 0.5, goal 0.1']);
    expect(merged.results[1]?.goals).toEqual([{ goal: 'errorRate', target: 0.1, actual: 0.5, ok: false }]);
  });

  it('should keep a 5-second time series per item and for the whole run', async () => {
    const samples = await load(
      csv(
        row('http_req_duration', 0, 1, 'item0'),
        row('http_req_duration', 4999, 3, 'item0', false),
        row('http_req_duration', 5000, 5, 'item0'),
        row('http_req_duration', 100, 7, 'item1')
      )
    );

    const { timeseries } = mergeRun(
      samples,
      [
        { profile: 'load', goals: {} },
        { profile: 'load', goals: {} },
      ],
      undefined,
      judge,
      10
    );
    const bucket = (ms: number): Date => new Date(Math.floor((T0 + ms) / 5000) * 5000);

    expect(timeseries).toEqual([
      { item: 0, bucket: bucket(0), rate: 0.4, errors: 1, p95Ms: 2.9 },
      { item: 0, bucket: bucket(5000), rate: 0.2, errors: 0, p95Ms: 5 },
      { item: 1, bucket: bucket(0), rate: 0.2, errors: 0, p95Ms: 7 },
      { item: null, bucket: bucket(0), rate: 0.6, errors: 1, p95Ms: 6.6 },
      { item: null, bucket: bucket(5000), rate: 0.2, errors: 0, p95Ms: 5 },
    ]);
  });

  it('should measure the window and the buckets from requests only, not from other tagged metrics after the last one', async () => {
    const requests = Array.from({ length: 100 }, (_, i) => row('http_req_duration', i * 100, 10, 'item0'));
    const after = ['iteration_duration', 'data_sent', 'http_req_blocked'].map((metric) => row(metric, 30_000, 1, 'item0'));

    const { results, timeseries } = mergeRun(await load(csv(...requests, ...after)), [{ profile: 'load', goals: {} }], undefined, judge, 10);

    expect(results[0]?.achievedRate).toBe(10);
    expect(timeseries.filter((t) => t.item === 0).map((t) => t.bucket.getTime())).toEqual([T0, T0 + 5000]);
  });

  describe('breakpoint rate', () => {
    const breakpoint = async (rows: string[], delaySec: number): Promise<number | null | undefined> =>
      mergeRun(await load(csv(...rows)), [{ profile: 'breakpoint', goals: { p95Ms: 100 } }], undefined, judge, delaySec).results[0]?.breakpointRate;

    it('should find the rate at which the item first broke a goal after the abort delay, not the rate of an earlier spike', async () => {
      // 0-5 s: 20 a second at 500 ms, inside the delay. 5-15 s: 10 a second at 10 ms. From 15 s: 10 a second at 500 ms.
      const spike = Array.from({ length: 100 }, (_, i) => row('http_req_duration', i * 50, 500, 'item0'));
      const calm = Array.from({ length: 100 }, (_, i) => row('http_req_duration', 5000 + i * 100, 10, 'item0'));
      const broken = Array.from({ length: 50 }, (_, i) => row('http_req_duration', 15_000 + i * 100, 500, 'item0'));

      await expect(breakpoint([...spike, ...calm, ...broken], 10)).resolves.toBe(10);
    });

    it("should take a bucket rate over the bucket's own request span, not the whole 5 seconds", async () => {
      // The item starts 3 s into a bucket, so its first bucket holds 2 s of requests, 10 a second.
      const rows = Array.from({ length: 50 }, (_, i) => row('http_req_duration', 3000 + i * 100, 500, 'item0'));

      await expect(breakpoint(rows, 0)).resolves.toBe(10);
    });

    it('should take the rate the live numbers stopped the run at, even with no bucket wholly after the abort delay', async () => {
      // Stopped 1.5 s after a 10 s delay that ends inside the 10-15 s bucket, so no bucket can be judged.
      const rows = Array.from({ length: 24 }, (_, i) => row('http_req_duration', 500 + i * 500, 500, 'item0'));
      const samples = await load(csv(...rows));
      const item = { profile: 'breakpoint', goals: { p95Ms: 100 } };

      expect(mergeRun(samples, [item], undefined, judge, 10).results[0]?.breakpointRate).toBeNull();
      expect(mergeRun(samples, [{ ...item, stoppedAtRate: 2.5 }], undefined, judge, 10).results[0]?.breakpointRate).toBe(2.5);
    });

    it('should take the rate the live numbers stopped the run at over the first breaking bucket', async () => {
      const rows = Array.from({ length: 50 }, (_, i) => row('http_req_duration', 3000 + i * 100, 500, 'item0'));

      await expect(
        load(csv(...rows)).then((samples) =>
          mergeRun(samples, [{ profile: 'breakpoint', goals: { p95Ms: 100 }, stoppedAtRate: 7 }], undefined, judge, 0)
        )
      ).resolves.toMatchObject({ results: [{ breakpointRate: 7 }, { item: null }] });
    });

    it('should not judge a bucket with fewer than two requests', async () => {
      const calm = Array.from({ length: 100 }, (_, i) => row('http_req_duration', i * 100, 10, 'item0'));

      await expect(breakpoint([...calm, row('http_req_duration', 10_500, 500, 'item0')], 0)).resolves.toBeNull();
    });
  });

  it('should read quoted fields, and skip blank lines and rows of other scenarios', async () => {
    const quoted = 'checks,1794000000000,1.000000,"is 200, fast",,,,,,,,item0,,';
    const samples = await load(gzipSync([HEADER, quoted, '', row('checks', 0, 1, 'teardown')].join('\n')));

    expect(mergeRun(samples, [{ profile: 'load', goals: {} }], undefined, judge, 10).results[0]?.checksRate).toBe(1);
  });

  describe('with unusual files', () => {
    const one = (samples: Samples): ResultRow | undefined => mergeRun(samples, [{ profile: 'load', goals: {} }], undefined, judge, 10).results[0];
    const good = [row('http_req_duration', 0, 10, 'item0'), row('http_req_duration', 1000, 30, 'item0')];

    it('should skip a short row and a row with a non-numeric value or timestamp', async () => {
      const bad = [
        'http_req_duration',
        'http_req_duration,abc,5.000000,,,,true,,GET,GET /x,HTTP/1.1,item0,,200',
        'http_req_duration,1794000000500,oops,,,,true,,GET,GET /x,HTTP/1.1,item0,,200',
        'http_req_duration,1794000000500,,,,,true,,GET,GET /x,HTTP/1.1,item0,,200',
      ];

      const result = one(await load(csv(...good, ...bad)));

      expect(result).toMatchObject({ requests: 2, p50Ms: 20, maxMs: 30, achievedRate: 1 });
    });

    it('should read CRLF lines, reordered columns and extra columns', async () => {
      const header = 'scenario,extra,metric_value,metric_name,expected_response,timestamp';
      const rows = [`item0,x,10.000000,http_req_duration,true,${T0}`, `item0,y,30.000000,http_req_duration,false,${T0 + 1000}`];

      const result = one(await load(gzipSync([header, ...rows].join('\r\n') + '\r\n')));

      expect(result).toMatchObject({ requests: 2, errors: 1, p50Ms: 20, achievedRate: 1 });
    });

    it('should ignore rows tagged with an item the run does not have', async () => {
      const result = mergeRun(
        await load(csv(...good, row('http_req_duration', 0, 99, 'item7'))),
        [{ profile: 'load', goals: {} }],
        undefined,
        judge,
        10
      );

      expect(result.results.map((r) => r.requests)).toEqual([2, 2]);
    });

    it('should bucket timestamps that are not aligned to 5 seconds by their own 5-second window', async () => {
      const { timeseries } = mergeRun(
        await load(
          csv(row('http_req_duration', 4_999, 1, 'item0'), row('http_req_duration', 5_001, 1, 'item0'), row('http_req_duration', 5_002, 1, 'item0'))
        ),
        [{ profile: 'load', goals: {} }],
        undefined,
        judge,
        10
      );

      expect(timeseries.filter((t) => t.item === 0).map((t) => [t.bucket.getTime(), t.rate])).toEqual([
        [T0, 0.2],
        [T0 + 5000, 0.4],
      ]);
    });
  });

  it('should keep a row whose quoted field contains a newline, and reject a quote that is never closed', async () => {
    const split = `checks,${T0},1.000000,"is 200,\nfast",,,,,,,,item0,,\nhttp_req_duration,${T0},5.000000,,,,true,,GET,GET /x,HTTP/1.1,item0,,200`;

    const result = mergeRun(await load(gzipSync(`${HEADER}\n${split}\n`)), [{ profile: 'load', goals: {} }], undefined, judge, 10).results[0];

    expect(result).toMatchObject({ requests: 1, checksRate: 1 });

    const open = gzipSync(`${HEADER}\nchecks,${T0},1.000000,"open\n${'x'.repeat(2000)}\n${'y'.repeat(2000)}\n`);

    await expect(addSamples(open, new Map(), { maxBytes: 1_000_000, maxLineBytes: 3000 })).rejects.toThrow('samples file has a line longer than');
  });

  it('should refuse a file that is not gzip, and one without the needed columns', async () => {
    await expect(load(Buffer.from('metric_name\n'))).rejects.toThrow();
    await expect(load(gzipSync('metric_name,timestamp\n'))).rejects.toThrow('samples lack the columns metric_value, expected_response, scenario');
  });

  it('should reject a line longer than the line cap, a file larger than the total cap, and a truncated gzip', async () => {
    const long = gzipSync(`${HEADER}\n${'x'.repeat(2000)}\n`);

    await expect(addSamples(long, new Map(), { maxBytes: 1_000_000, maxLineBytes: 1024 })).rejects.toThrow(
      'samples file has a line longer than 1 KB'
    );

    const big = gzipSync([HEADER, ...Array.from({ length: 100 }, (_, i) => row('http_req_duration', i, 1, 'item0'))].join('\n'));

    await expect(addSamples(big, new Map(), { maxBytes: 1024 * 1024, maxLineBytes: 1024 })).resolves.toBeUndefined();
    await expect(addSamples(big, new Map(), { maxBytes: 2048, maxLineBytes: 1024 })).rejects.toThrow(
      'samples file is larger than 0.001953125 MB once decompressed'
    );

    const whole = csv(row('http_req_duration', 0, 1, 'item0'));

    await expect(load(whole.subarray(0, whole.length - 8))).rejects.toThrow();
  });

  describe('with real k6 files', () => {
    it("should match k6's own summary for a one-pod run", async () => {
      const summary = JSON.parse(gunzipSync(fixture('one-pod.summary.json.gz')).toString()) as {
        metrics: Record<string, { values: Record<string, number> }>;
      };
      const k6 = summary.metrics['http_req_duration{scenario:item0}']?.values ?? {};

      const { results } = mergeRun(
        await load(fixture('one-pod.samples.csv.gz')),
        [
          { profile: 'load', goals: {} },
          { profile: 'smoke', goals: {} },
        ],
        undefined,
        judge,
        10
      );

      // k6 writes samples with 6 decimals, so the merged values match its summary to about a nanosecond.
      expect(results[0]?.p50Ms).toBeCloseTo(k6.med ?? NaN, 5);
      expect(results[0]?.p90Ms).toBeCloseTo(k6['p(90)'] ?? NaN, 5);
      expect(results[0]?.p95Ms).toBeCloseTo(k6['p(95)'] ?? NaN, 5);
      expect(results[0]?.p99Ms).toBeCloseTo(k6['p(99)'] ?? NaN, 5);
      expect(results[0]?.maxMs).toBeCloseTo(k6.max ?? NaN, 5);
      expect(results[0]?.checksRate).toBe(summary.metrics['checks{scenario:item0}']?.values.rate);
      expect(results[1]).toMatchObject({ requests: 20, errorRate: summary.metrics['http_req_failed{scenario:item1}']?.values.rate, checksRate: 0 });
    });

    it("should match k6's percentiles for an item with one request and one with two", async () => {
      const summary = JSON.parse(gunzipSync(fixture('small-n.summary.json.gz')).toString()) as {
        metrics: Record<string, { values: Record<string, number> }>;
      };

      const { results } = mergeRun(
        await load(fixture('small-n.samples.csv.gz')),
        [
          { profile: 'smoke', goals: {} },
          { profile: 'smoke', goals: {} },
        ],
        undefined,
        judge,
        10
      );

      for (const [index, requests] of [1, 2].entries()) {
        const k6 = summary.metrics[`http_req_duration{scenario:item${index}}`]?.values ?? {};

        expect(results[index]?.requests).toBe(requests);
        expect(results[index]?.p50Ms).toBeCloseTo(k6.med ?? NaN, 5);
        expect(results[index]?.p90Ms).toBeCloseTo(k6['p(90)'] ?? NaN, 5);
        expect(results[index]?.p95Ms).toBeCloseTo(k6['p(95)'] ?? NaN, 5);
        expect(results[index]?.p99Ms).toBeCloseTo(k6['p(99)'] ?? NaN, 5);
        expect(results[index]?.maxMs).toBeCloseTo(k6.max ?? NaN, 5);
      }
    });

    it('should merge two pods exactly, not average their percentiles', async () => {
      const { results } = mergeRun(
        await load(fixture('two-pod-0.samples.csv.gz'), fixture('two-pod-1.samples.csv.gz')),
        [{ profile: 'load', goals: {} }],
        undefined,
        judge,
        10
      );

      // Computed from the two files with k6's method by a separate script.
      expect(results[0]).toMatchObject({ requests: 269, errors: 0, checksRate: 1 });
      expect(results[0]?.p50Ms).toBeCloseTo(0.302538, 6);
      expect(results[0]?.p95Ms).toBeCloseTo(0.406635, 6);
      expect(results[0]?.p99Ms).toBeCloseTo(0.4630976, 6);
      expect(results[0]?.achievedRate).toBeCloseTo(28.2611, 3);
    });
  });
});

describe('classified errors', () => {
  const items = [{ profile: 'load', goals: {} }];
  const request = (ms: number, ok: boolean): string => row('http_req_duration', ms, 10, 'item0', ok);
  const verdict = (ms: number, error: boolean): string => row('restless_request_errors', ms, error ? 1 : 0, 'item0');

  it('should count an item with classified verdicts by them, not by the status', async () => {
    const samples = await load(
      csv(request(0, false), verdict(0, false), request(10, true), verdict(10, true), request(20, true), verdict(20, false))
    );

    const [item] = mergeRun(samples, items, undefined, judge, 0).results;

    expect(item).toMatchObject({ requests: 3, errors: 1 });
    expect(item?.errorRate).toBeCloseTo(1 / 3);
  });

  it('should add the verdicts of every pod', async () => {
    const samples = await load(csv(request(0, true), verdict(0, true)), csv(request(0, true), verdict(0, false)));

    expect(mergeRun(samples, items, undefined, judge, 0).results[0]).toMatchObject({ requests: 2, errors: 1 });
  });

  it('should keep counting by status for an item with no verdicts', async () => {
    const samples = await load(csv(request(0, false), request(10, true)));

    expect(mergeRun(samples, items, undefined, judge, 0).results[0]).toMatchObject({ requests: 2, errors: 1 });
  });
});

describe('mergeSamplers', () => {
  const pod = (counts: { valid: number; explore: number; miss: number }, probes = 100, valid = 34) => ({
    restless: {
      samplers: {
        item1: {
          scenario: 'deliveries',
          discovery: { probes, valid, misses: 60, errors: probes - valid - 60 },
          requested: { valid: 70, explore: 20, miss: 10 },
          achieved: { valid: 0, explore: 0, miss: 0 },
          counts,
        },
      },
    },
  });

  it('should sum counts over the pods and recompute the achieved mix', () => {
    const [merged] = mergeSamplers([pod({ valid: 60, explore: 30, miss: 10 }), pod({ valid: 80, explore: 10, miss: 10 })]);

    expect(merged).toMatchObject({ item: 1, counts: { valid: 140, explore: 40, miss: 20 }, achieved: { valid: 70, explore: 20, miss: 10 } });
  });

  it('should take discovery from the first pod, not add it up', () => {
    const [merged] = mergeSamplers([pod({ valid: 1, explore: 0, miss: 0 }, 100, 34), pod({ valid: 1, explore: 0, miss: 0 }, 100, 34)]);

    expect(merged?.discovery).toEqual({ probes: 100, valid: 34, misses: 60, errors: 6 });
    expect(merged?.requested).toEqual({ valid: 70, explore: 20, miss: 10 });
  });

  it('should give an achieved mix of zeros when nothing was sent', () => {
    expect(mergeSamplers([pod({ valid: 0, explore: 0, miss: 0 })])[0]?.achieved).toEqual({ valid: 0, explore: 0, miss: 0 });
  });

  it('should return nothing for summaries without samplers', () => {
    expect(mergeSamplers([{}, { restless: {} }])).toEqual([]);
  });

  it('should order the items by position', () => {
    const [a] = mergeSamplers([pod({ valid: 1, explore: 0, miss: 0 })]);
    const second = {
      restless: {
        samplers: {
          item0: { ...(a as object), counts: { valid: 0, explore: 1, miss: 0 } },
          ...pod({ valid: 1, explore: 0, miss: 0 }).restless.samplers,
        },
      },
    };

    expect(mergeSamplers([second]).map((m) => m.item)).toEqual([0, 1]);
  });
});

describe('error metric name', () => {
  it('should match the one the scenarios record', () => {
    const name = (file: string, pattern: RegExp): string | undefined => pattern.exec(readFileSync(file, 'utf8'))?.[1];

    const scenarios = name('../../scenarios/_lib/options.js', /ERROR_METRIC\s*=\s*'([^']+)'/);

    expect(scenarios).toBeDefined();
    expect(name('src/results/models/merge.ts', /VERDICT_METRIC\s*=\s*'([^']+)'/)).toBe(scenarios);
  });
});
