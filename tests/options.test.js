import { describe, it, expect } from 'vitest';
import { buildOptions, itemGoals, normalizeMix } from '../scenarios/_lib/options.js';

const registry = {
  reads: {
    module: { iterate() {} },
    manifest: { name: 'reads', endpoints: [{ method: 'GET', path: '/x' }], goals: { p95Ms: 300, errorRate: 0.01, minRate: 5 }, expectedLatencyMs: 200 },
  },
  writes: {
    module: { iterate() {}, teardown() {} },
    manifest: { name: 'writes', endpoints: [{ method: 'POST', path: '/x' }], writeEnabled: ['POST /x'], goals: {} },
  },
};

const run = (over = {}) => ({
  runId: 'r1',
  items: [{ scenario: 'reads', profile: 'load', rate: 10, durationSec: 100 }],
  targets: { reads: 'http://reads', writes: 'http://writes' },
  safety: { errorRate: 0.2, p99Ms: 5000 },
  ...over,
});

describe('buildOptions', () => {
  it('drops the url system tag so tokens in query strings stay out of results', () => {
    const { systemTags } = buildOptions(run(), registry);
    expect(systemTags).toContain('name');
    expect(systemTags).not.toContain('url');
  });

  it('builds one k6 scenario per item, all executing iterate', () => {
    const o = buildOptions(run(), registry);
    expect(Object.keys(o.scenarios)).toEqual(['item0']);
    expect(o.scenarios.item0).toMatchObject({ executor: 'ramping-arrival-rate', exec: 'iterate', preAllocatedVUs: 3 });
  });

  it('spreads each flow over as many seconds as it has steps, so the rate stays in requests per second', () => {
    const flows = { ...registry, flow: { module: { iterate() {} }, manifest: { ...registry.reads.manifest, name: 'flow', flowSteps: 3 } } };
    const items = [
      { scenario: 'reads', profile: 'load', rate: 10, durationSec: 100 },
      { scenario: 'flow', profile: 'load', rate: 10, durationSec: 100 },
      { scenario: 'flow', profile: 'soak', rate: 6, durationSec: 100 },
    ];
    const o = buildOptions(run({ items, targets: { reads: 'http://reads', flow: 'http://flow' } }), flows);
    expect(o.scenarios.item0.timeUnit).toBe('1s');
    expect(o.scenarios.item1).toMatchObject({ timeUnit: '3s', preAllocatedVUs: o.scenarios.item0.preAllocatedVUs });
    expect(o.scenarios.item1.stages).toEqual(o.scenarios.item0.stages);
    expect(o.scenarios.item2).toMatchObject({ executor: 'constant-arrival-rate', rate: 6, timeUnit: '3s' });
  });

  describe('the VU cap of a run', () => {
    const two = [
      { scenario: 'reads', profile: 'load', rate: 10, durationSec: 100 },
      { scenario: 'reads', profile: 'load', rate: 30, durationSec: 100 },
    ];
    const vus = (o) => Object.values(o.scenarios).map((s) => [s.preAllocatedVUs, s.maxVUs]);

    it('leaves maxVUs alone without a cap', () => {
      expect(vus(buildOptions(run({ items: two }), registry))).toEqual([[3, 12], [9, 36]]);
      expect(vus(buildOptions(run({ items: two, pods: 2 }), registry))).toEqual([[3, 12], [9, 36]]);
    });

    it('clamps the one item to the pods times the cap per pod', () => {
      expect(vus(buildOptions(run({ pods: 2, maxVusPerPod: 5 }), registry))).toEqual([[3, 10]]);
    });

    it('shares the cap between items in proportion to their pre-allocated VUs', () => {
      expect(vus(buildOptions(run({ items: two, pods: 2, maxVusPerPod: 16 }), registry))).toEqual([[3, 8], [9, 24]]);
    });

    it('never goes below the pre-allocated VUs', () => {
      expect(vus(buildOptions(run({ items: two, pods: 1, maxVusPerPod: 12 }), registry))).toEqual([[3, 3], [9, 9]]);
    });

    it('keeps a maxVUs already under the cap', () => {
      expect(vus(buildOptions(run({ pods: 2, maxVusPerPod: 100 }), registry))).toEqual([[3, 12]]);
    });
  });

  it('lets item goals override manifest goals', () => {
    const o = buildOptions(run({ items: [{ scenario: 'reads', profile: 'load', rate: 10, durationSec: 100, goals: { p95Ms: 100 } }] }), registry);
    expect(o.thresholds['http_req_duration{scenario:item0}']).toEqual(['p(95)<100']);
    expect(o.thresholds['http_req_failed{scenario:item0}']).toEqual(['rate<=0.01']);
  });

  it('adds overall goals and safety limits on load requests only', () => {
    const o = buildOptions(run({ overall: { errorRate: 0.01 } }), registry);
    expect(o.thresholds['http_req_failed{phase:load}']).toEqual([
      'rate<=0.01',
      { threshold: 'rate<=0.2', abortOnFail: true, delayAbortEval: '10s' },
    ]);
    expect(o.thresholds.http_req_failed).toBeUndefined();
    expect(o.thresholds.http_req_duration).toBeUndefined();
  });

  const p99Abort = { threshold: 'p(99)<5000', abortOnFail: true, delayAbortEval: '10s' };

  it('lets a load item run at the rate the target sustains: no p99 abort, error abort kept', () => {
    const o = buildOptions(run(), registry);
    expect(JSON.stringify(o.thresholds)).not.toContain('p(99)');
    expect(o.thresholds['http_req_failed{phase:load}']).toContainEqual({ threshold: 'rate<=0.2', abortOnFail: true, delayAbortEval: '10s' });
  });

  it.each(['smoke', 'soak', 'spike', 'stress', 'breakpoint'])('keeps the p99 abort and the error abort for a %s item', (profile) => {
    const o = buildOptions(run({ items: [{ scenario: 'reads', profile, rate: 20, durationSec: 60 }] }), registry);
    expect(o.thresholds['http_req_duration{scenario:item0}']).toContainEqual(p99Abort);
    expect(o.thresholds['http_req_failed{phase:load}']).toContainEqual({ threshold: 'rate<=0.2', abortOnFail: true, delayAbortEval: '10s' });
  });

  it('applies the p99 abort only to the non-load items of a mixed run', () => {
    const items = [
      { scenario: 'reads', profile: 'load', rate: 10, durationSec: 60 },
      { scenario: 'reads', profile: 'smoke', rate: 1, durationSec: 30 },
    ];
    const o = buildOptions(run({ items }), registry);
    expect(o.thresholds['http_req_duration{scenario:item1}']).toContainEqual(p99Abort);
    expect(o.thresholds['http_req_duration{scenario:item0}']).not.toContainEqual(p99Abort);
  });

  it('tags every item scenario as load, which setup never carries', () => {
    const items = [
      { scenario: 'reads', profile: 'load', rate: 10, durationSec: 60 },
      { scenario: 'reads', profile: 'smoke', rate: 1, durationSec: 30 },
    ];
    const o = buildOptions(run({ items }), registry);
    expect(Object.values(o.scenarios).map((s) => s.tags)).toEqual([{ phase: 'load' }, { phase: 'load' }]);
  });

  it('makes breakpoint goals abort the run and drops minRate, which a ramp from 0 always misses early', () => {
    const o = buildOptions(run({ items: [{ scenario: 'reads', profile: 'breakpoint', rate: 100, durationSec: 60 }] }), registry);
    expect(o.thresholds['http_req_duration{scenario:item0}']).toEqual([
      { threshold: 'p(95)<300', abortOnFail: true, delayAbortEval: '10s' },
      { threshold: 'p(99)<5000', abortOnFail: true, delayAbortEval: '10s' },
    ]);
    expect(o.thresholds['http_reqs{scenario:item0}']).toBeUndefined();
  });

  it('with goals off, a breakpoint item has no goal thresholds, item overrides are dropped and safety stays', () => {
    const items = [{ scenario: 'reads', profile: 'breakpoint', rate: 100, durationSec: 60, goals: { p95Ms: 50, errorRate: 0.001 } }];
    const o = buildOptions(run({ items, overall: { errorRate: 0.01 } }), registry, { goals: false });
    expect(Object.keys(o.thresholds).sort()).toEqual(['http_req_duration{scenario:item0}', 'http_req_failed{phase:load}']);
    expect(o.thresholds['http_req_duration{scenario:item0}']).toEqual([{ threshold: 'p(99)<5000', abortOnFail: true, delayAbortEval: '10s' }]);
    expect(o.thresholds['http_req_failed{phase:load}']).toEqual([{ threshold: 'rate<=0.2', abortOnFail: true, delayAbortEval: '10s' }]);
  });

  it('allows short smoke and soak runs', () => {
    const items = [
      { scenario: 'reads', profile: 'smoke', rate: 1, durationSec: 1 },
      { scenario: 'reads', profile: 'soak', rate: 1, durationSec: 5 },
    ];
    expect(() => buildOptions(run({ items }), registry)).not.toThrow();
  });

  it('makes breakpoint errorRate and checkRate goals abort the run too', () => {
    const goals = { errorRate: 0.05, checkRate: 0.9 };
    const o = buildOptions(run({ items: [{ scenario: 'reads', profile: 'breakpoint', rate: 100, durationSec: 60, goals }] }), registry);
    expect(o.thresholds['http_req_failed{scenario:item0}']).toEqual([{ threshold: 'rate<=0.05', abortOnFail: true, delayAbortEval: '10s' }]);
    expect(o.thresholds['checks{scenario:item0}']).toEqual([{ threshold: 'rate>=0.9', abortOnFail: true, delayAbortEval: '10s' }]);
  });

  it('numbers items in order for mixed runs', () => {
    const o = buildOptions(run({ items: [
      { scenario: 'reads', profile: 'soak', rate: 5, durationSec: 60 },
      { scenario: 'writes', profile: 'smoke', rate: 1, durationSec: 60 },
    ] }), registry);
    expect(Object.keys(o.scenarios)).toEqual(['item0', 'item1']);
  });

  it('accepts a runId of 64 safe characters', () => {
    expect(() => buildOptions(run({ runId: 'a.B_c-9'.padEnd(64, 'x') }), registry)).not.toThrow();
  });

  it('keeps only the safety limits when goals are off', () => {
    const items = [{ scenario: 'reads', profile: 'soak', rate: 10, durationSec: 100 }];
    const o = buildOptions(run({ items, overall: { errorRate: 0.01 } }), registry, { goals: false });
    expect(o.thresholds).toEqual({
      'http_req_failed{phase:load}': [{ threshold: 'rate<=0.2', abortOnFail: true, delayAbortEval: '10s' }],
      'http_req_duration{scenario:item0}': [{ threshold: 'p(99)<5000', abortOnFail: true, delayAbortEval: '10s' }],
    });
    expect(Object.keys(o.scenarios)).toEqual(['item0']);
  });

  it('still validates the run when goals are off', () => {
    expect(() => buildOptions(run({ overall: { p95Ms: -1 } }), registry, { goals: false })).toThrow(/overall: p95Ms must be > 0/);
  });

  it('requests the percentiles reports need', () => {
    expect(buildOptions(run(), registry).summaryTrendStats).toEqual(['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)']);
  });

  it.each([
    [{ runId: '' }, /runId is required/],
    [{ runId: 'a\nb' }, /runId must match/],
    [{ runId: 'a'.repeat(65) }, /runId must match/],
    [{ items: [] }, /items must be a non-empty list/],
    [{ safety: undefined }, /safety\.errorRate and safety\.p99Ms are required/],
    [{ items: [{ scenario: 'nope', profile: 'load', rate: 1, durationSec: 1 }] }, /items\[0\]: unknown scenario "nope"/],
    [{ items: [{ scenario: 'reads', profile: 'warp', rate: 1, durationSec: 1 }] }, /items\[0\]: unknown profile "warp"/],
    [{ items: [{ scenario: 'reads', profile: 'load', rate: 0, durationSec: 1 }] }, /rate must be an integer >= 1/],
    [{ items: [{ scenario: 'reads', profile: 'load', rate: 1, durationSec: 1.5 }] }, /durationSec must be an integer >= 1/],
    [{ targets: {} }, /no target URL for "reads"/],
    [{ targets: { reads: 'ftp://x' } }, /items\[0\]: target for "reads" must be an http\(s\) URL/],
    [{ targets: { reads: 'reads' } }, /target for "reads" must be an http\(s\) URL/],
    [{ items: [{ scenario: 'constructor', profile: 'load', rate: 10, durationSec: 100 }] }, /unknown scenario "constructor"/],
    [{ items: [{ scenario: 'reads', profile: 'constructor', rate: 10, durationSec: 100 }] }, /unknown profile "constructor"/],
    [{ items: [{ scenario: 'reads', profile: '__proto__', rate: 10, durationSec: 100 }] }, /unknown profile "__proto__"/],
    [{ items: [{ scenario: 'reads', profile: 'load', rate: 10, durationSec: 9 }] }, /items\[0\]: profile "load" needs durationSec >= 10/],
    [{ items: [{ scenario: 'reads', profile: 'breakpoint', rate: 10, durationSec: 5 }] }, /profile "breakpoint" needs durationSec >= 10/],
    [{ items: [{ scenario: 'reads', profile: 'spike', rate: 9, durationSec: 100 }] }, /items\[0\]: profile "spike" needs rate >= 10/],
    [{ items: [null] }, /items\[0\] must be an object/],
    [{ items: ['reads'] }, /items\[0\] must be an object/],
    [{ items: [{ scenario: 'reads', profile: 'load', rate: 10, durationSec: 100, goals: { p95ms: 1 } }] }, /items\[0\]\.goals: unknown goal "p95ms"/],
    [{ items: [{ scenario: 'reads', profile: 'load', rate: 10, durationSec: 100, goals: { p95Ms: '300' } }] }, /items\[0\]\.goals: p95Ms must be a finite number/],
    [{ items: [{ scenario: 'reads', profile: 'load', rate: 10, durationSec: 100, goals: { p99Ms: 0 } }] }, /items\[0\]\.goals: p99Ms must be > 0/],
    [{ items: [{ scenario: 'reads', profile: 'load', rate: 10, durationSec: 100, goals: { minRate: -1 } }] }, /items\[0\]\.goals: minRate must be >= 0/],
    [{ items: [{ scenario: 'reads', profile: 'load', rate: 10, durationSec: 100, goals: { errorRate: 1.5 } }] }, /items\[0\]\.goals: errorRate must be within 0\.\.1/],
    [{ items: [{ scenario: 'reads', profile: 'load', rate: 10, durationSec: 100, goals: { checkRate: -0.1 } }] }, /items\[0\]\.goals: checkRate must be within 0\.\.1/],
    [{ overall: { nope: 1 } }, /overall: unknown goal "nope"/],
    [{ overall: { errorRate: Infinity } }, /overall: errorRate must be a finite number/],
    [{ safety: { errorRate: 0, p99Ms: 5000 } }, /safety\.errorRate must be a number in \(0, 1\]/],
    [{ safety: { errorRate: 1.1, p99Ms: 5000 } }, /safety\.errorRate must be a number in \(0, 1\]/],
    [{ safety: { errorRate: '0.2', p99Ms: 5000 } }, /safety\.errorRate must be a number in \(0, 1\]/],
    [{ safety: { errorRate: 0.2, p99Ms: 0 } }, /safety\.p99Ms must be a finite number > 0/],
    [{ safety: { errorRate: 0.2, p99Ms: Infinity } }, /safety\.p99Ms must be a finite number > 0/],
    [{ safety: { errorRate: 0.2 } }, /safety\.errorRate and safety\.p99Ms are required/],
  ])('rejects %o', (over, message) => {
    expect(() => buildOptions(run(over), registry)).toThrow(message);
  });

  it('validates the manifest goals of a used scenario', () => {
    const bad = { ...registry, reads: { ...registry.reads, manifest: { ...registry.reads.manifest, goals: { errorRate: 2 } } } };
    expect(() => buildOptions(run(), bad)).toThrow(/items\[0\]\.goals: errorRate must be within 0\.\.1/);
  });

  it('rejects a scenario without iterate()', () => {
    const broken = { ...registry, reads: { ...registry.reads, module: {} } };
    expect(() => buildOptions(run(), broken)).toThrow(/reads\/requests\.js must export iterate\(\)/);
  });

  it('rejects write-enabled scenarios without teardown()', () => {
    const broken = { ...registry, writes: { ...registry.writes, module: { iterate() {} } } };
    const r = run({ items: [{ scenario: 'writes', profile: 'smoke', rate: 1, durationSec: 1 }] });
    expect(() => buildOptions(r, broken)).toThrow(/writes enables writes but requests\.js has no teardown\(\)/);
  });

  it('gives setup and teardown room for the handoff waits, and keeps k6 defaults without a grace', () => {
    const opts = buildOptions(run(), registry, { startGraceSec: 120 });
    expect(opts.setupTimeout).toBe('150s');
    expect(opts.teardownTimeout).toBe('180s');
    expect(buildOptions(run(), registry)).not.toHaveProperty('setupTimeout');
  });

  it('refuses a grace that would make NaN timeouts', () => {
    expect(() => buildOptions(run(), registry, { startGraceSec: Number.NaN })).toThrow('startGraceSec must be a positive number');
  });
});

describe('itemGoals', () => {
  const manifest = { goals: { p95Ms: 300, minRate: 5 } };

  it('lets item goals override manifest goals', () => {
    expect(itemGoals({ profile: 'load', goals: { p95Ms: 100 } }, manifest)).toEqual({ p95Ms: 100, minRate: 5 });
  });

  it('drops minRate for a breakpoint item', () => {
    expect(itemGoals({ profile: 'breakpoint', goals: { minRate: 9 } }, manifest)).toEqual({ p95Ms: 300 });
  });
});

describe('normalizeMix', () => {
  it('defaults to 70:20:10', () => {
    expect(normalizeMix(undefined)).toEqual({ valid: 70, explore: 20, miss: 10 });
    expect(normalizeMix({})).toEqual({ valid: 70, explore: 20, miss: 10 });
  });

  it('shares what the given fields leave among the empty ones in the default ratio', () => {
    expect(normalizeMix({ valid: 40 })).toEqual({ valid: 40, explore: 40, miss: 20 });
    expect(normalizeMix({ miss: 10 })).toEqual({ valid: 70, explore: 20, miss: 10 });
    expect(normalizeMix({ miss: 40 }).valid).toBeCloseTo(46.667, 2);
    expect(normalizeMix({ valid: 50, miss: 30 })).toEqual({ valid: 50, explore: 20, miss: 30 });
  });

  it('gives the empty fields nothing when the given ones add up to 100', () => {
    expect(normalizeMix({ valid: 60, explore: 40 })).toEqual({ valid: 60, explore: 40, miss: 0 });
  });

  it('keeps three given fields that add up to 100', () => {
    expect(normalizeMix({ valid: 10, explore: 10, miss: 80 })).toEqual({ valid: 10, explore: 10, miss: 80 });
  });

  it('treats null like empty', () => {
    expect(normalizeMix({ valid: null, explore: 60 })).toEqual({ valid: 35, explore: 60, miss: 5 });
  });
});

describe('validateRun mix', () => {
  const sampled = {
    ...registry,
    sampled: { module: { sampler: { explore() {}, near() {}, miss() {}, classify() {}, send() {} } }, manifest: { name: 'sampled', endpoints: [{ method: 'GET', path: '/x' }], goals: {} } },
  };
  const withMix = (mix, scenario = 'sampled') =>
    run({ items: [{ scenario, profile: 'load', rate: 10, durationSec: 100, mix }], targets: { sampled: 'http://s', reads: 'http://r' } });

  it('accepts a sampler scenario without iterate() and a partial mix', () => {
    expect(() => buildOptions(withMix({ valid: 50 }), sampled)).not.toThrow();
    expect(() => buildOptions(withMix(undefined), sampled)).not.toThrow();
  });

  it('refuses three given fields that do not add up to 100', () => {
    expect(() => buildOptions(withMix({ valid: 50, explore: 20, miss: 20 }), sampled)).toThrow(/items\[0\]: mix must add up to 100 when all three are given, got 90/);
  });

  it('refuses given fields over 100', () => {
    expect(() => buildOptions(withMix({ valid: 80, miss: 30 }), sampled)).toThrow(/items\[0\]: mix adds up to 110, over 100/);
  });

  it('refuses a field that is not a whole percentage from 0 to 100', () => {
    for (const bad of [-1, 101, 12.5, '10', NaN]) {
      expect(() => buildOptions(withMix({ valid: bad }), sampled)).toThrow(/items\[0\]: mix\.valid must be a whole number from 0 to 100/);
    }
  });

  it('refuses an unknown field and a non-object', () => {
    expect(() => buildOptions(withMix({ hit: 1 }), sampled)).toThrow(/items\[0\]: unknown mix field "hit"/);
    expect(() => buildOptions(withMix([70]), sampled)).toThrow(/items\[0\]: mix must be an object/);
  });

  it('refuses a mix on a scenario without a sampler', () => {
    expect(() => buildOptions(withMix({ valid: 50 }, 'reads'), sampled)).toThrow(/items\[0\]: reads has no sampler, so mix does not apply/);
  });

  it('refuses a sampler missing a function, and one next to setup()', () => {
    const broken = { sampled: { ...sampled.sampled, module: { sampler: { explore() {} } } } };
    expect(() => buildOptions(withMix(undefined), broken)).toThrow(/sampled\/requests.js sampler must export near, miss, classify, send as functions/);
    const both = { sampled: { ...sampled.sampled, module: { ...sampled.sampled.module, setup() {} } } };
    expect(() => buildOptions(withMix(undefined), both)).toThrow(/sampled\/requests.js cannot have both sampler and setup\(\)/);
  });
});

describe('normalizeMix edge cases', () => {
  it('shares 100 in the default ratio when all three are empty, and when two are given', () => {
    expect(normalizeMix({ valid: null, explore: undefined, miss: null })).toEqual({ valid: 70, explore: 20, miss: 10 });
    expect(normalizeMix({ valid: 20, explore: 30 })).toEqual({ valid: 20, explore: 30, miss: 50 });
  });

  it('gives a fractional share when the remainder does not split evenly', () => {
    const mix = normalizeMix({ explore: 50 });
    expect(mix.valid).toBeCloseTo(43.75, 5);
    expect(mix.miss).toBeCloseTo(6.25, 5);
  });
});

describe('sampler items in buildOptions', () => {
  const sampler = { explore() {}, near() {}, miss() {}, classify() {}, send() {} };
  const reg = { s: { module: { sampler }, manifest: { name: 's', endpoints: [{ method: 'GET', path: '/x' }], goals: { errorRate: 0.02, p95Ms: 300 } } }, ...registry };
  const sampled = (items, over) => buildOptions(run({ items, targets: { s: 'http://s', reads: 'http://r', writes: 'http://w' } }), reg, over);
  const item = { scenario: 's', profile: 'load', rate: 10, durationSec: 100 };

  it('refuses a null mix', () => {
    expect(() => sampled([{ ...item, mix: null }])).toThrow(/items\[0\]: mix must be an object/);
  });

  it('sets setupTimeout to cover the discovery cap, the request timeout and a margin', () => {
    expect(sampled([item]).setupTimeout).toBe('100s');
  });

  it('adds the start grace to the discovery setupTimeout', () => {
    expect(sampled([item], { startGraceSec: 100 }).setupTimeout).toBe('200s');
  });

  it('adds 10 s per source read, once for each sampler scenario however many items it has', () => {
    const src = (n) => ({ api: 'a', path: '/', items: 'i', id: 'id', n });
    const withSources = {
      two: { module: { sampler }, manifest: { ...reg.s.manifest, name: 'two', sources: { a: src(1), b: src(2) } } },
      one: { module: { sampler }, manifest: { ...reg.s.manifest, name: 'one', sources: { c: src(3) } } },
      plain: { module: { iterate() {} }, manifest: { ...reg.s.manifest, name: 'plain', sources: { d: src(4) } } },
    };
    const targets = { s: 'http://s', two: 'http://t', one: 'http://o', plain: 'http://p', a: 'http://a' };
    const timeout = (scenarios) => buildOptions(run({ items: scenarios.map((scenario) => ({ ...item, scenario })), targets }), { ...reg, ...withSources }).setupTimeout;

    expect(timeout(['s'])).toBe('100s');
    expect(timeout(['two'])).toBe('120s');
    expect(timeout(['two', 'two', 'one'])).toBe('130s');
    expect(timeout(['s', 'plain'])).toBe('100s');
  });

  it('leaves setupTimeout alone when no item has a sampler', () => {
    expect(buildOptions(run(), registry).setupTimeout).toBeUndefined();
  });

  it('reads the error rate goal of a sampler item from the classified errors, not from http_req_failed', () => {
    const o = sampled([item]);
    expect(o.thresholds['restless_request_errors{scenario:item0}']).toEqual(['rate<=0.02']);
    expect(o.thresholds['http_req_failed{scenario:item0}']).toBeUndefined();
    expect(o.thresholds['http_req_duration{scenario:item0}']).toEqual(['p(95)<300']);
  });

  it('keeps http_req_failed for the error goal of an item without a sampler', () => {
    const o = sampled([item, { scenario: 'reads', profile: 'load', rate: 10, durationSec: 100 }]);
    expect(o.thresholds['http_req_failed{scenario:item1}']).toEqual(['rate<=0.01']);
  });

  it('applies the safety error limit to the classified errors too, aborting the run', () => {
    const o = sampled([item]);
    expect(o.thresholds['restless_request_errors{phase:load}']).toEqual([{ threshold: 'rate<=0.2', abortOnFail: true, delayAbortEval: '10s' }]);
    expect(o.thresholds['http_req_failed{phase:load}']).toBeDefined();
  });

  it('applies an overall error goal to the classified errors too', () => {
    const o = sampled([item], {}) && buildOptions(run({ items: [item], targets: { s: 'http://s' }, overall: { errorRate: 0.05 } }), reg);
    expect(o.thresholds['restless_request_errors{phase:load}']).toContain('rate<=0.05');
  });

  it('adds no classified-error threshold without a sampler item', () => {
    expect(Object.keys(buildOptions(run(), registry).thresholds).filter((k) => k.startsWith('restless_request_errors'))).toEqual([]);
  });
});

describe('validateRun values and source targets', () => {
  const sampler = { explore() {}, near() {}, miss() {}, classify() {}, send() {} };
  const sourced = {
    sampled: {
      module: { sampler },
      manifest: {
        name: 'sampled',
        endpoints: [{ method: 'GET', path: '/x' }],
        goals: {},
        params: { product: { type: 'source', source: 'products' }, n: { type: 'int', min: 1, max: 2 } },
        sources: { products: { api: 'catalog', path: '/p', items: 'items', id: 'id' } },
      },
    },
  };
  const make = (values, targets = { sampled: 'http://s', catalog: 'http://c' }) =>
    run({ items: [{ scenario: 'sampled', profile: 'load', rate: 10, durationSec: 100, ...(values === undefined ? {} : { values }) }], targets });

  it('accepts picked ids for a source param', () => {
    expect(() => buildOptions(make({ product: ['a', 7] }), sourced)).not.toThrow();
    expect(() => buildOptions(make(undefined), sourced)).not.toThrow();
  });
  it('refuses a source without a target URL, or with one that is not http(s)', () => {
    expect(() => buildOptions(make(undefined, { sampled: 'http://s' }), sourced)).toThrow(/source "products": no target URL for "catalog" in targets/);
    expect(() => buildOptions(make(undefined, { sampled: 'http://s', catalog: 'ftp://c' }), sourced)).toThrow(/target for "catalog" must be an http\(s\) URL/);
  });
  it('refuses values that are not an object of non-empty id lists', () => {
    expect(() => buildOptions(make([]), sourced)).toThrow(/items\[0\]: values must be an object/);
    expect(() => buildOptions(make({ product: [] }), sourced)).toThrow(/values.product must be a non-empty list of ids/);
    expect(() => buildOptions(make({ product: [{}] }), sourced)).toThrow(/values.product must be a non-empty list of ids/);
  });
  it('refuses values for a param that is not a source param', () => {
    expect(() => buildOptions(make({ n: ['1'] }), sourced)).toThrow(/values.n: not a source param of sampled/);
    expect(() => buildOptions(make({ nope: ['1'] }), sourced)).toThrow(/values.nope: not a source param of sampled/);
  });
});
