import { describe, it, expect, vi, beforeEach } from 'vitest';
import exec from './stubs/k6-execution.js';
import { created } from './stubs/k6-metrics.js';
import { calls } from './stubs/k6-http.js';

const sent = [];
const legacy = vi.fn();

vi.mock('../scenarios/_registry.js', () => ({
  registry: {
    sampled: {
      manifest: { name: 'sampled', endpoints: [{ method: 'GET', path: '/a' }], goals: {}, params: { n: { type: 'int', min: 1, max: 3 } } },
      module: {
        sampler: {
          missStatuses: [404],
          explore: (r, p) => ({ id: p.n(r), kind: 'explore' }),
          near: (r, v) => ({ id: v.id, kind: 'valid' }),
          miss: () => ({ id: 0, kind: 'miss' }),
          classify: (res) => (res.status === 200 ? 'valid' : res.status === 404 ? 'miss' : 'error'),
          send(ctx, input, kind) {
            sent.push(kind);
            return ctx.get(`/a?id=${input.id}`);
          },
        },
      },
    },
    plain: { manifest: { name: 'plain', endpoints: [{ method: 'GET', path: '/p' }], goals: {} }, module: { iterate: legacy } },
  },
}));

const run = {
  runId: 'r1',
  items: [
    { scenario: 'sampled', profile: 'smoke', rate: 1, durationSec: 5, mix: { valid: 50, explore: 50 } },
    { scenario: 'plain', profile: 'smoke', rate: 1, durationSec: 5 },
  ],
  targets: { sampled: 'http://s', plain: 'http://p' },
  safety: { errorRate: 0.5, p99Ms: 1000 },
};

globalThis.__ENV = { RESTLESS_RUN: JSON.stringify(run) };
const main = await import('../scenarios/_lib/main.js');
const { registry } = await import('../scenarios/_registry.js');

beforeEach(() => {
  sent.length = 0;
  calls.length = 0;
  legacy.mockClear();
});

describe('main.js with a sampler', () => {
  it('runs discovery in setup, hands it to iterate, and records the discovery numbers', () => {
    const data = main.setup();
    expect(data.sampled).toMatchObject({ probes: 100, valid: 100, misses: 0, errors: 0 });
    expect(data.sampled.pool).toHaveLength(30);
    expect(sent).toEqual(Array(100).fill('explore'));
    expect(created.get('item0_discovery_probes').values).toEqual([100]);
    expect(data.plain).toBeUndefined();
  });

  it('sends discovery probes expecting the miss statuses and tagged restless_kind explore', () => {
    main.setup();
    const params = calls[0].args[1];
    expect(params.tags.restless_kind).toBe('explore');
    expect(params.responseCallback).toEqual({ expectedStatuses: [{ min: 200, max: 399 }, 404] });
  });

  it('sends each request by the item mix, tags it and counts its kind', () => {
    exec.scenario.name = 'item0';
    const data = main.setup();
    sent.length = 0;
    calls.length = 0;
    for (let i = 0; i < 400; i++) main.iterate(data);
    const explore = sent.filter((k) => k === 'explore').length;
    expect(sent.filter((k) => k === 'miss')).toHaveLength(0);
    expect(explore).toBeGreaterThan(140);
    expect(explore).toBeLessThan(260);
    expect(calls.every((c) => ['valid', 'explore'].includes(c.args[1].tags.restless_kind))).toBe(true);
    expect(created.get('item0_kind_explore').values).toHaveLength(explore);
    expect(created.get('item0_kind_valid').values).toHaveLength(400 - explore);
  });

  describe('seeding', () => {
    const urlsFor = async ({ vu, pod }) => {
      vi.resetModules();
      globalThis.__ENV = { RESTLESS_RUN: JSON.stringify(run), JOB_COMPLETION_INDEX: String(pod) };
      const fresh = await import('../scenarios/_lib/main.js');
      const { default: freshExec } = await import('./stubs/k6-execution.js');
      const { calls: freshCalls } = await import('./stubs/k6-http.js');
      freshExec.scenario.name = 'item0';
      freshExec.vu.idInTest = vu;
      const data = fresh.setup();
      freshCalls.length = 0;
      for (let i = 0; i < 40; i++) fresh.iterate(data);
      return freshCalls.map((c) => c.args[0]);
    };

    it('repeats the same requests for the same run id, worker and pod', async () => {
      const a = await urlsFor({ vu: 1, pod: 0 });
      expect(a).toHaveLength(40);
      expect(await urlsFor({ vu: 1, pod: 0 })).toEqual(a);
    });

    it('draws other requests for another worker or another pod', async () => {
      const a = await urlsFor({ vu: 1, pod: 0 });
      expect(await urlsFor({ vu: 2, pod: 0 })).not.toEqual(a);
      expect(await urlsFor({ vu: 1, pod: 1 })).not.toEqual(a);
    });
  });

  it('fails with a clear message when the handoff brought no data for the scenario', () => {
    exec.scenario.name = 'item0';
    expect(() => main.iterate({})).toThrow(/no discovery data for "sampled"/);
  });

  it('counts a classify error in the error rate, the check and the kind counter, also when classify throws', () => {
    exec.scenario.name = 'item0';
    const data = main.setup();
    const sampler = registry.sampled.module.sampler;
    const classify = sampler.classify;
    created.get('restless_request_errors').values.length = 0;
    sampler.classify = () => {
      throw new Error('boom');
    };
    main.iterate(data);
    sampler.classify = (res) => (res.status === 200 ? 'error' : 'valid');
    main.iterate(data);
    sampler.classify = classify;
    main.iterate(data);
    expect(created.get('restless_request_errors').values).toEqual([true, true, false]);
    expect(created.get('item0_kind_valid').values.length + created.get('item0_kind_explore').values.length).toBeGreaterThanOrEqual(3);
  });

  it('moves the valid share to explore when discovery found nothing', () => {
    exec.scenario.name = 'item0';
    for (let i = 0; i < 50; i++) main.iterate({ sampled: { pool: [] } });
    expect(sent.every((k) => k === 'explore')).toBe(true);
  });

  it('leaves a scenario without a sampler to its own iterate', () => {
    exec.scenario.name = 'item1';
    const data = main.setup();
    sent.length = 0;
    main.iterate(data);
    expect(legacy).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([]);
  });

  it('adds discovery numbers and the achieved mix to summary.json and the stdout line', () => {
    const metrics = {
      http_reqs: { values: { count: 10 } },
      item0_kind_valid: { values: { count: 6 } },
      item0_kind_explore: { values: { count: 3 } },
      item0_kind_miss: { values: { count: 1 } },
      item0_discovery_probes: { values: { value: 120 } },
      item0_discovery_valid: { values: { value: 30 } },
      item0_discovery_misses: { values: { value: 80 } },
      item0_discovery_errors: { values: { value: 10 } },
    };
    const out = main.handleSummary({ metrics });
    const json = JSON.parse(out['/results/summary.json']);
    expect(json.restless.samplers.item0).toMatchObject({
      scenario: 'sampled',
      discovery: { probes: 120, valid: 30, misses: 80, errors: 10 },
      achieved: { valid: 60, explore: 30, miss: 10 },
      requested: { valid: 50, explore: 50, miss: 0 },
    });
    expect(out.stdout).toContain('item0 sampled: discovery 120 probes, 30 valid, 80 misses, 10 errors; mix valid 60% explore 30% miss 10%');
  });
});
