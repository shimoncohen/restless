import { describe, expect, it } from 'vitest';
import type { RequestsExport, Run } from './api';
import { memoryShare, memoryWarning, mixLine, pickedLine, phases, preStartChecks, requestsLine, runTitle, saturated } from './runView';

const run = (over: Partial<Run>): Run =>
  ({
    state: 'passed',
    pods: 2,
    createdAt: '2026-11-17T10:00:00.000Z',
    startedAt: '2026-11-17T10:00:05.000Z',
    collectingAt: '2026-11-17T10:00:35.000Z',
    endedAt: '2026-11-17T10:00:40.000Z',
    items: [{ scenario: 'httpbin-get', profile: 'load', durationSec: 30 }],
    ...over,
  }) as Run;

describe('runView', () => {
  it('should name the run after its scenarios and their shared profile', () => {
    expect(runTitle(run({}))).toBe('httpbin-get load test');
    const mixed = run({ items: [{ scenario: 'a', profile: 'load' }, { scenario: 'b', profile: 'spike' }] as Run['items'] });
    expect(runTitle(mixed)).toBe('a, b test');
  });

  it('should time every phase of a finished run from its timestamps', () => {
    const got = phases(run({}), 0);
    expect(got.map((p) => [p.label, p.kind, Number(p.weight.toFixed(2))])).toEqual([
      ['Starting', 'done', 5],
      ['Running', 'running', 30],
      ['Collecting', 'done', 5],
      ['Passed', 'result', 1.8],
    ]);
    expect(got[1]?.detail).toMatch(/, 30s on 2 pods$/);
    expect(got[3]?.tone).toBe('success');
  });

  it('should leave out phases a stopped run never reached', () => {
    const got = phases(run({ state: 'aborted', startedAt: null, collectingAt: null, endedAt: '2026-11-17T10:00:03.000Z' }), 0);
    expect(got.map((p) => p.label)).toEqual(['Starting', 'Aborted']);
  });

  it('should mark the current phase of a live run and keep the rest to come', () => {
    const live = run({ state: 'running', collectingAt: null, endedAt: null });
    const got = phases(live, Date.parse('2026-11-17T10:00:15.000Z'));
    expect(got.map((p) => [p.label, p.kind])).toEqual([
      ['Starting', 'done'],
      ['Running', 'current'],
      ['Collecting', 'todo'],
      ['Result', 'todo'],
    ]);
    expect(got[1]?.detail).toMatch(/^since /);
  });

  it('should show a live run that is collecting as running done and collecting current', () => {
    const got = phases(run({ state: 'collecting', endedAt: null }), Date.parse('2026-11-17T10:00:38.000Z'));
    expect(got.map((p) => [p.label, p.kind, Number(p.weight.toFixed(2))])).toEqual([
      ['Starting', 'done', 5],
      ['Running', 'running', 30],
      ['Collecting', 'current', 3],
      ['Result', 'todo', 1.8],
    ]);
  });

  it('should end a stopped run that has started but has no end time without a time on its result', () => {
    const got = phases(run({ state: 'failed', collectingAt: null, endedAt: null }), Date.parse('2026-11-17T10:00:20.000Z'));
    expect(got.map((p) => [p.label, p.kind])).toEqual([
      ['Starting', 'done'],
      ['Running', 'current'],
      ['Failed', 'result'],
    ]);
    expect(got[2]?.detail).toBeUndefined();
    expect(got[2]?.tone).toBe('error');
  });
});

describe('preStartChecks', () => {
  const env = { name: 'dev', isProd: false, allowedHosts: ['httpbin.org'], maxRate: 100 } as Parameters<typeof preStartChecks>[0];

  it('should check each target host and the peak against the environment', () => {
    const got = preStartChecks(env, ['a', 'b', 'c'], { a: 'https://httpbin.org/x', b: 'http://evil.test', c: '' }, 150);
    expect(got).toEqual([
      { tone: 'success', text: 'Host httpbin.org allowed' },
      { tone: 'error', text: 'Host evil.test not allowed in dev' },
      { tone: 'default', text: 'No target for c yet' },
      { tone: 'error', text: 'Over the limit of 100 req/s' },
    ]);
  });

  it('should flag production and say nothing before an environment is chosen', () => {
    expect(preStartChecks({ ...env!, isProd: true }, [], {}, undefined)).toEqual([{ tone: 'warning', text: 'dev is production' }]);
    expect(preStartChecks(undefined, ['a'], {}, 1)).toEqual([]);
  });

  it('should not check the peak in an environment without a rate limit', () => {
    expect(preStartChecks({ ...env!, maxRate: undefined }, [], {}, 100000)).toEqual([]);
  });
});

describe('saturated', () => {
  it('should not call the load generator saturated when it dropped nothing', () => {
    expect(saturated({ requests: 400, droppedIterations: 0 })).toBe(false);
  });

  it('should not call the load generator saturated when it dropped under 1% of iterations', () => {
    expect(saturated({ requests: 403, droppedIterations: 1 })).toBe(false);
    expect(saturated({ requests: 991, droppedIterations: 9 })).toBe(false);
  });

  it('should call the load generator saturated when it dropped 1% of iterations or more', () => {
    expect(saturated({ requests: 990, droppedIterations: 10 })).toBe(true);
    expect(saturated({ requests: 0, droppedIterations: 3 })).toBe(true);
  });
});

describe('mixLine with sources', () => {
  const sampler = {
    item: 0,
    discovery: { probes: 100, valid: 34, misses: 60, errors: 6, sourceItems: { products: { items: 12, dropped: 1 }, zones: { items: 3, dropped: 0 } } },
    requested: { valid: 70, explore: 20, miss: 10 },
    achieved: { valid: 70, explore: 20, miss: 10 },
    counts: { valid: 7, explore: 2, miss: 1 },
  };

  it('should add each source with its items and the ones dropped', () => {
    expect(mixLine(sampler)).toBe(
      'Mix sent: 70% valid, 20% explore, 10% miss · discovery: 100 probes, 34 valid · products: 12 items, 1 dropped · zones: 3 items, 0 dropped'
    );
  });
});

describe('mixLine', () => {
  const sampler = {
    item: 0,
    discovery: { probes: 100, valid: 34, misses: 60, errors: 6 },
    requested: { valid: 70, explore: 20, miss: 10 },
    achieved: { valid: 69.5, explore: 20, miss: 10.5 },
    counts: { valid: 139, explore: 40, miss: 21 },
  };

  it('should state the mix sent and what discovery found', () => {
    expect(mixLine(sampler)).toBe('Mix sent: 69.5% valid, 20% explore, 10.5% miss · discovery: 100 probes, 34 valid');
  });

  it('should say so when nothing was sent', () => {
    expect(mixLine({ ...sampler, counts: { valid: 0, explore: 0, miss: 0 }, achieved: { valid: 0, explore: 0, miss: 0 } })).toBe(
      'No requests sent · discovery: 100 probes, 34 valid'
    );
  });
});

describe('pickedLine', () => {
  const sampler = (sourceItems?: Record<string, { items: number; dropped: number }>) =>
    ({ item: 1, discovery: { probes: 1, valid: 1, misses: 0, errors: 0, sourceItems }, requested: {}, achieved: {}, counts: {} }) as never;
  const two = (values?: Record<string, string[]>) => run({ items: [{ scenario: 'a' }, { scenario: 'b', values }] as Run['items'] });

  it('should name the picked items of the run item the sampler belongs to', () => {
    expect(pickedLine(two({ product: ['p1', 'p2'], zone: ['z'] }), sampler({ products: { items: 3, dropped: 0 } }))).toBe('Items picked: product p1, p2; zone z');
  });

  it.each([['no values', undefined], ['empty picks', { product: [] }]])('should say random for %s', (_, values) => {
    expect(pickedLine(two(values), sampler({ products: { items: 3, dropped: 0 } }))).toBe('Items picked: random');
  });

  it('should say nothing for an item without sources', () => {
    expect(pickedLine(two({ product: ['p1'] }), sampler())).toBeNull();
  });
});

describe('requestsLine', () => {
  const exported = (over: Partial<RequestsExport>): RequestsExport => ({ lines: 1_234_567, bytes: 1, pods: [0, 1], missingPods: [], refused: 0, skippedLines: 0, truncatedPods: [], complete: true, ...over });

  it('should count the recorded requests with thousands separators when the log is whole', () => {
    expect(requestsLine(exported({}))).toBe('1,234,567 requests recorded');
  });

  it('should say request for a single one', () => {
    expect(requestsLine(exported({ lines: 1 }))).toBe('1 request recorded');
  });

  it('should name the missing pod', () => {
    expect(requestsLine(exported({ missingPods: [2], complete: false }))).toBe('1,234,567 requests recorded, incomplete: pod 2 missing');
  });

  it('should name several missing pods', () => {
    expect(requestsLine(exported({ missingPods: [1, 3], complete: false }))).toContain('incomplete: pods 1, 3 missing');
  });

  it('should say the storage budget was full when parts were refused', () => {
    expect(requestsLine(exported({ refused: 3, complete: false }))).toBe('1,234,567 requests recorded, incomplete: storage budget was full');
  });

  it('should name a pod that hit the recording cap and how many requests it skipped', () => {
    expect(requestsLine(exported({ truncatedPods: [1], skippedLines: 56, complete: false }))).toBe(
      '1,234,567 requests recorded, incomplete: pod 1 hit the recording cap (56 not recorded)'
    );
    expect(requestsLine(exported({ truncatedPods: [0, 1], skippedLines: 1500, complete: false }))).toContain('pods 0, 1 hit the recording cap (1,500 not recorded)');
  });

  it('should give both reasons when both apply', () => {
    expect(requestsLine(exported({ missingPods: [2], refused: 1, complete: false }))).toBe(
      '1,234,567 requests recorded, incomplete: pod 2 missing, storage budget was full'
    );
  });

  describe('pod memory', () => {
    const MIB = 1024 * 1024;
    const pod = (over: Partial<Run['podResults'][number]>): Run['podResults'][number] => ({
      pod: 0,
      exitCode: 0,
      memoryPeakBytes: 400 * MIB,
      memoryLimitBytes: 512 * MIB,
      vusMax: 30,
      memoryPerVuMi: 9.1,
      ...over,
    });

    it('should give the peak as a share of the limit, and null without a peak or a limit', () => {
      expect(memoryShare(pod({}))).toBe(400 / 512);
      expect(memoryShare(pod({ memoryPeakBytes: null }))).toBeNull();
      expect(memoryShare(pod({ memoryLimitBytes: null }))).toBeNull();
      expect(memoryShare(pod({ memoryLimitBytes: 0 }))).toBeNull();
    });

    it('should warn only about pods whose peak passed 80% of their limit', () => {
      const pods = [
        pod({ pod: 0, memoryPeakBytes: 483 * MIB }),
        pod({ pod: 1, memoryPeakBytes: 0.8 * 512 * MIB }),
        pod({ pod: 2, memoryLimitBytes: null }),
        pod({ pod: 3, memoryPeakBytes: 500 * MIB }),
      ];
      expect(memoryWarning(run({ podResults: pods }))).toBe(
        "Pods 0 (94%) and 3 (98%) used over 80% of their memory limit at their peak, so a longer or faster run may run out of memory: check the scenario's memoryPerVuMi against the memory per VU under Run pods."
      );
      expect(memoryWarning(run({ podResults: [pods[0]!] }))).toMatch(/^Pod 0 \(94%\) used over 80% of its memory limit at its peak/);
    });

    it('should not warn when no pod is near its limit or no pod reported', () => {
      expect(memoryWarning(run({ podResults: [pod({})] }))).toBeNull();
      expect(memoryWarning(run({ podResults: [] }))).toBeNull();
    });
  });
});
