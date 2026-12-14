import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { rng, paramsFrom } from '../scenarios/_lib/values.js';
import { discover, DISCOVERY_CAP_MS, PROBE_TIMEOUT_MS, pickKind, sampleRequest, probeContext } from '../scenarios/_lib/sampling.js';

// Fake clock: each send takes `sendMs`; sleep moves the clock.
function harness({ verdicts, sendMs = 20, missStatuses, keep }) {
  let t = 0;
  const starts = [];
  const sampler = {
    missStatuses,
    keep,
    explore: (r) => ({ n: starts.length, x: r() }),
    near: (r, v) => ({ near: v }),
    miss: () => ({ miss: true }),
    classify: (res) => res.verdict,
    send(ctx, input, kind) {
      starts.push(t);
      t += sendMs;
      return { verdict: verdicts(starts.length - 1, input, kind) };
    },
  };
  const deps = { sleep: (sec) => (t += sec * 1000), now: () => t };
  return { sampler, starts, deps, ctx: { as: () => ({}) } };
}

const run = (h) => discover({ sampler: h.sampler, ctx: h.ctx, params: {}, rng: rng('s'), ...h.deps });

describe('discover', () => {
  it('stops at 100 probes when the pool already holds 30 valid values', () => {
    const h = harness({ verdicts: () => 'valid' });
    const found = run(h);
    expect(found.probes).toBe(100);
    expect(found.pool).toHaveLength(30);
    expect(found).toMatchObject({ valid: 100, misses: 0, errors: 0 });
  });

  it('goes on to 300 probes while the pool holds fewer than 30', () => {
    const h = harness({ verdicts: (i) => (i % 20 === 0 ? 'valid' : 'miss') });
    const found = run(h);
    expect(found.probes).toBe(300);
    expect(found.pool).toHaveLength(15);
    expect(found.misses).toBe(285);
  });

  it('stops before 300 once the pool reaches 30 after the first 100', () => {
    const h = harness({ verdicts: (i) => (i >= 150 && i < 180 ? 'valid' : 'miss') });
    expect(run(h).probes).toBe(180);
  });

  it('does not start more than 10 requests in any second', () => {
    const h = harness({ verdicts: () => 'valid', sendMs: 5 });
    run(h);
    for (let i = 0; i + 10 < h.starts.length; i++) expect(h.starts[i + 10] - h.starts[i]).toBeGreaterThanOrEqual(1000);
  });

  it('does not wait extra after a slow probe', () => {
    const h = harness({ verdicts: () => 'valid', sendMs: 250 });
    run(h);
    expect(h.starts[1] - h.starts[0]).toBe(250);
  });

  it('counts errors and keeps only valid inputs in the pool', () => {
    const h = harness({ verdicts: (i) => ['valid', 'error', 'miss'][i % 3] });
    const found = run(h);
    expect(found.errors).toBe(33);
    expect(found.valid).toBe(34);
    expect(found.pool.every((v) => typeof v.x === 'number')).toBe(true);
  });

  it('pools what keep returns from a valid probe', () => {
    const h = harness({ verdicts: () => 'valid', keep: (input, res) => ({ kept: input.n, verdict: res.verdict }) });
    const found = run(h);
    expect(found.pool[0]).toEqual({ kept: 0, verdict: 'valid' });
  });

  it('sends every probe as an explore request', () => {
    const kinds = [];
    const h = harness({ verdicts: (i, input, kind) => (kinds.push(kind), 'valid') });
    run(h);
    expect(new Set(kinds)).toEqual(new Set(['explore']));
  });
});

describe('discover guards', () => {
  it('stops probing after the wall-time cap even before 300 probes, once past the minimum', () => {
    const h = harness({ verdicts: () => 'miss', sendMs: 2000 });
    const found = run(h);
    expect(found.probes).toBeLessThan(300);
    expect(found.probes).toBeLessThanOrEqual(Math.ceil(DISCOVERY_CAP_MS / 2000));
  });

  it('counts a classify that throws as an error and goes on', () => {
    const h = harness({ verdicts: () => 'valid' });
    h.sampler.classify = (res) => {
      if (h.starts.length === 3) throw new Error('boom');
      return res.verdict;
    };
    const found = run(h);
    expect(found.errors).toBe(1);
    expect(found.probes).toBe(100);
  });

  it('counts a send that throws as an error', () => {
    const h = harness({ verdicts: () => 'valid' });
    const send = h.sampler.send;
    let n = 0;
    h.sampler.send = (...a) => {
      if (++n === 3) throw new Error('boom');
      return send(...a);
    };
    expect(run(h).errors).toBe(1);
  });
});

describe('pickKind', () => {
  const kinds = (mix, poolSize, n = 20000) => {
    const r = rng('s');
    const count = { valid: 0, explore: 0, miss: 0 };
    for (let i = 0; i < n; i++) count[pickKind(r, mix, poolSize)] += 1;
    return count;
  };

  it('follows the mix', () => {
    const c = kinds({ valid: 70, explore: 20, miss: 10 }, 5);
    expect(c.valid / 20000).toBeCloseTo(0.7, 1);
    expect(c.explore / 20000).toBeCloseTo(0.2, 1);
    expect(c.miss / 20000).toBeCloseTo(0.1, 1);
  });

  it('moves the valid share to explore when the pool is empty', () => {
    const c = kinds({ valid: 70, explore: 20, miss: 10 }, 0);
    expect(c.valid).toBe(0);
    expect(c.explore / 20000).toBeCloseTo(0.9, 1);
    expect(c.miss / 20000).toBeCloseTo(0.1, 1);
  });

  it('never picks a kind with a zero share', () => {
    expect(kinds({ valid: 100, explore: 0, miss: 0 }, 3).valid).toBe(20000);
    expect(kinds({ valid: 0, explore: 0, miss: 100 }, 3).miss).toBe(20000);
  });
});

describe('sampleRequest', () => {
  const h = harness({ verdicts: (i, input, kind) => ({ valid: 'valid', explore: 'miss', miss: 'miss' })[kind] });
  const base = { sampler: h.sampler, params: {}, rng: rng('s'), pool: [{ a: 1 }] };

  it('builds a valid request near a pool value', () => {
    const out = sampleRequest({ ...base, ctx: h.ctx, mix: { valid: 100, explore: 0, miss: 0 } });
    expect(out.kind).toBe('valid');
    expect(out.input).toEqual({ near: { a: 1 } });
  });

  it('builds an explore request and a miss request', () => {
    expect(sampleRequest({ ...base, ctx: h.ctx, mix: { valid: 0, explore: 100, miss: 0 } }).input).toHaveProperty('x');
    expect(sampleRequest({ ...base, ctx: h.ctx, mix: { valid: 0, explore: 0, miss: 100 } }).input).toEqual({ miss: true });
  });

  it('explores when the pool is empty', () => {
    const out = sampleRequest({ ...base, pool: [], ctx: h.ctx, mix: { valid: 100, explore: 0, miss: 0 } });
    expect(out.kind).toBe('explore');
  });

  it('is an error only when classify says error: a miss and an invalid neighbour are not', () => {
    const verdict = (v) => {
      const s = harness({ verdicts: () => v });
      return sampleRequest({ ...base, sampler: s.sampler, ctx: s.ctx, mix: { valid: 100, explore: 0, miss: 0 } }).error;
    };
    expect(verdict('miss')).toBe(false);
    expect(verdict('valid')).toBe(false);
    expect(verdict('error')).toBe(true);
  });

  it('sends through ctx.as with the kind and the scenario miss statuses, so a 4xx miss is not a failed request', () => {
    const seen = [];
    const ctx = { as: (kind, statuses) => (seen.push([kind, statuses]), {}) };
    const s = harness({ verdicts: () => 'miss', missStatuses: [404] });
    sampleRequest({ ...base, sampler: s.sampler, ctx, mix: { valid: 0, explore: 0, miss: 100 } });
    sampleRequest({ ...base, sampler: s.sampler, ctx, mix: { valid: 0, explore: 100, miss: 0 } });
    expect(seen).toEqual([['miss', [404]], ['explore', [404]]]);
  });
});

describe('sampleRequest guards', () => {
  const base = (h) => ({ sampler: h.sampler, ctx: h.ctx, params: {}, rng: rng('s'), pool: [{ a: 1 }], mix: { valid: 100, explore: 0, miss: 0 } });

  it('reports a throwing classify as an error', () => {
    const h = harness({ verdicts: () => 'valid' });
    h.sampler.classify = () => {
      throw new Error('boom');
    };
    expect(sampleRequest(base(h))).toMatchObject({ kind: 'valid', error: true });
  });

  it('reports a throwing send as an error', () => {
    const h = harness({ verdicts: () => 'valid' });
    h.sampler.send = () => {
      throw new Error('boom');
    };
    expect(sampleRequest(base(h))).toMatchObject({ kind: 'valid', error: true });
  });
});

describe('probeContext', () => {
  it('expects the miss statuses, because a probe that finds nothing is not a failed request', () => {
    const ctx = { as: (kind, statuses, params) => [kind, statuses, params] };
    const timeout = { timeout: PROBE_TIMEOUT_MS };
    expect(probeContext(ctx, { missStatuses: [404] })).toEqual(['explore', [404], timeout]);
    expect(probeContext(ctx, {})).toEqual(['explore', [], timeout]);
  });
});

describe('discovery against the chart', () => {
  it('lasts less than the start grace the other pods wait for pod 0', () => {
    const values = readFileSync(new URL('../helm/values.yaml', import.meta.url), 'utf8');
    const grace = Number(/^\s*startGraceSec:\s*(\d+)/m.exec(values)?.[1]);

    expect(grace).toBeGreaterThan(0);
    expect((DISCOVERY_CAP_MS + PROBE_TIMEOUT_MS) / 1000).toBeLessThan(grace);
  });
});

describe('pool items', () => {
  const params = (allowed) => ({ product: Object.assign(() => 'x', { allows: (id) => allowed.includes(id) }) });
  const base = { ctx: { as: () => ({}) }, mix: { valid: 100, explore: 0, miss: 0 } };
  const sampler = (log) => ({
    explore: () => ({ kind: 'explore' }),
    near: (r, v) => ({ near: v }),
    miss: () => ({}),
    classify: () => 'valid',
    send: (ctx, input, kind) => {
      log.push([kind, input]);
      return {};
    },
  });

  it('discover records the item ids drawn for each pooled value', () => {
    const h = harness({ verdicts: () => 'valid' });
    const real = paramsFrom({ params: { product: { type: 'source', source: 'p' } } }, { p: [{ id: 'A' }, { id: 'B' }] });
    const sampler = { ...h.sampler, explore: (r, ps) => ({ id: ps.product(r) }) };
    const found = discover({ sampler, ctx: h.ctx, params: real, rng: rng('s'), ...h.deps });
    expect(found.poolItems).toHaveLength(30);
    expect(found.poolItems.every((tags, i) => tags.product === found.pool[i].id)).toBe(true);
  });

  it('sampleRequest reuses only pooled values whose items the run item allows', () => {
    const log = [];
    const pool = ['a1', 'b1', 'a2'];
    const poolItems = [{ product: 'A' }, { product: 'B' }, { product: 'A' }];
    for (let i = 0; i < 50; i++) sampleRequest({ ...base, sampler: sampler(log), params: params(['A']), rng: rng(`s${i}`), pool, poolItems });
    expect(log.every(([kind]) => kind === 'valid')).toBe(true);
    expect(new Set(log.map(([, input]) => input.near))).toEqual(new Set(['a1', 'a2']));
  });

  it('falls back to explore when no pooled value fits the picked items', () => {
    const log = [];
    const out = sampleRequest({ ...base, sampler: sampler(log), params: params(['C']), rng: rng('s'), pool: ['a1'], poolItems: [{ product: 'A' }] });
    expect(out.kind).toBe('explore');
  });

  it('treats a pool without tags as usable by everyone', () => {
    const out = sampleRequest({ ...base, sampler: sampler([]), params: params(['C']), rng: rng('s'), pool: ['a1'] });
    expect(out.kind).toBe('valid');
  });
});
