import { describe, it, expect, vi, beforeEach } from 'vitest';

const seen = [];
let exec;
let calls = [];
let responses = [];

vi.mock('../scenarios/_registry.js', () => ({
  registry: {
    footed: {
      manifest: {
        name: 'footed',
        endpoints: [{ method: 'GET', path: '/f' }],
        goals: {},
        params: { product: { type: 'source', source: 'products' }, point: { type: 'geo', within: 'product.footprint', nearDeg: 0.1 } },
        sources: { products: { api: 'catalog', path: '/p', items: 'items', id: 'id', fields: { footprint: 'fp', extra: 'extra' } } },
      },
      module: {
        sampler: {
          explore: (r, p) => ({ id: p.product(r), pt: p.point(r) }),
          near: (r, v, p) => ({ id: v.id, pt: p.point.near(r, v.pt) }),
          miss: () => ({ id: 0 }),
          classify: () => 'valid',
          send(ctx, input) {
            seen.push(input);
            return ctx.get(`/f?id=${input.id}`);
          },
        },
      },
    },
    badparam: {
      manifest: { name: 'badparam', endpoints: [{ method: 'GET', path: '/b' }], goals: {}, params: { n: { type: 'int', min: 3, max: 1 } } },
      module: { sampler: { explore: () => ({}), near: () => ({}), miss: () => ({}), classify: () => 'valid', send: () => ({}) } },
    },
    sampled: {
      manifest: {
        name: 'sampled',
        endpoints: [{ method: 'GET', path: '/a' }],
        goals: {},
        params: { product: { type: 'source', source: 'products' } },
        sources: { products: { api: 'catalog', path: '/p', items: 'items', id: 'id', label: 'name' } },
      },
      module: {
        sampler: {
          explore: (r, p) => ({ id: p.product(r) }),
          near: (r, v) => ({ id: v.id }),
          miss: () => ({ id: 0 }),
          classify: () => 'valid',
          send(ctx, input) {
            seen.push(input.id);
            return ctx.get(`/a?id=${input.id}`);
          },
        },
      },
    },
  },
}));

const products = { status: 200, body: JSON.stringify({ items: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }] }) };
const make = (values, ...answers) => makeRun([{ scenario: 'sampled', ...(values ? { values } : {}) }], {}, ...answers);

const makeRun = async (items, env, ...answers) => {
  vi.resetModules();
  const run = {
    runId: 'r1',
    items: items.map((i) => ({ profile: 'smoke', rate: 1, durationSec: 5, ...i })),
    targets: { badparam: 'http://b', sampled: 'http://s', footed: 'http://f', catalog: 'http://cat' },
    safety: { errorRate: 0.5, p99Ms: 1000 },
  };
  globalThis.__ENV = { RESTLESS_RUN: JSON.stringify(run), ...env };
  const main = await import('../scenarios/_lib/main.js');
  ({ calls, responses } = await import('./stubs/k6-http.js'));
  ({ default: exec } = await import('./stubs/k6-execution.js'));
  exec.scenario.name = 'item0';
  calls.length = 0;
  responses.push(...answers);
  return main;
};

beforeEach(() => {
  seen.length = 0;
});

describe('main.js with a sources file', () => {
  const file = (entries) => {
    globalThis.open = vi.fn(() => JSON.stringify(entries));
    return { RESTLESS_SOURCES_FILE: '/results/sources.json' };
  };
  const entry = (ids) => ({ items: ids.map((id) => ({ id, label: id.toUpperCase(), fields: {} })), stats: { items: ids.length, dropped: 4 }, boxes: {} });
  const files = { 'sampled/products': entry(['a', 'b', 'c']) };

  it('leaves the sources out of the setup data and fetches nothing from the source API', async () => {
    const main = await makeRun([{ scenario: 'sampled' }], file(files));
    const data = main.setup();

    expect(data.sampled).not.toHaveProperty('sources');
    expect(data.sampled).not.toHaveProperty('sourceStats');
    expect(calls.some((c) => c.args[0].startsWith('http://cat'))).toBe(false);
    expect(data.sampled.probes).toBe(100);
  });

  it('draws request values from the file items, all of them when nothing is picked', async () => {
    const main = await makeRun([{ scenario: 'sampled' }], file(files));
    const data = main.setup();
    seen.length = 0;
    for (let i = 0; i < 60; i++) main.iterate(data);

    expect(new Set(seen.filter((id) => id !== 0))).toEqual(new Set(['a', 'b', 'c']));
  });

  it('draws only the picked items', async () => {
    const main = await makeRun([{ scenario: 'sampled', values: { product: ['b'] } }], file(files));
    const data = main.setup();
    seen.length = 0;
    for (let i = 0; i < 20; i++) main.iterate(data);

    expect(new Set(seen.filter((id) => id !== 0))).toEqual(new Set(['b']));
  });

  it('reports the item counts from the file', async () => {
    const main = await makeRun([{ scenario: 'sampled' }], file(files));
    main.setup();
    const { created } = await import('./stubs/k6-metrics.js');

    expect(created.get('item0_source_products_items').values).toEqual([3]);
    expect(created.get('item0_source_products_dropped').values).toEqual([4]);
  });

  it('fails at init when the file lacks a source of the scenario', async () => {
    await expect(makeRun([{ scenario: 'sampled' }], file({}))).rejects.toThrow('has no source sampled/products');
  });
});

describe('main.js with sources', () => {
  it('fails at init, not at the first request, when a sampler scenario declares a bad param', async () => {
    await expect(makeRun([{ scenario: 'badparam' }], {})).rejects.toThrow('n: min 3 is above max 1');
  });

  it('fetches the source before discovery and puts its items in the setup data', async () => {
    const main = await make(undefined, products);
    const data = main.setup();
    expect(calls[0].args[0]).toBe('http://cat/p');
    expect(calls[1].args[0]).toMatch(/^http:\/\/s\/a\?id=/);
    expect(data.sampled.sources.products.map((i) => i.id)).toEqual(['a', 'b', 'c']);
    expect(data.sampled.probes).toBe(100);
  });

  it('draws discovery and request values from every item when none is picked', async () => {
    const main = await make(undefined, products);
    const data = main.setup();
    main.iterate(data);
    expect(new Set(seen)).toEqual(new Set(['a', 'b', 'c']));
  });

  it('draws only from the picked items, in discovery and in requests', async () => {
    const main = await make({ product: ['b'] }, products);
    const data = main.setup();
    for (let i = 0; i < 20; i++) main.iterate(data);
    expect(new Set(seen.filter((id) => id !== 0))).toEqual(new Set(['b']));
  });

  it('builds the request values from the items that came with the setup data, as another pod does', async () => {
    const main = await make({ product: ['c'] });
    const data = { sampled: { pool: [], probes: 0, valid: 0, misses: 0, errors: 0, sources: { products: [{ id: 'c', label: 'C', fields: {} }, { id: 'a', label: 'A', fields: {} }] } } };
    main.iterate(data);
    expect(seen).toEqual(['c']);
    expect(calls.some((c) => c.args[0].startsWith('http://cat'))).toBe(false);
  });

  it('fails setup with the reason when the source cannot be read', async () => {
    const main = await make(undefined, 503);
    expect(() => main.setup()).toThrow('source "products": catalog answered status 503');
  });

  it('fails setup when the source lists no item', async () => {
    const main = await make(undefined, { status: 200, body: JSON.stringify({ items: [] }) });
    expect(() => main.setup()).toThrow('source "products": lists no item');
  });

  it('fails setup when a picked id is gone, before any probe', async () => {
    const main = await make({ product: ['b', 'zzz'] }, products);
    expect(() => main.setup()).toThrow('param "product": the source "products" no longer lists zzz');
    expect(calls).toHaveLength(1);
  });

  describe('items with footprints', () => {
    const sq = (x) => ({ type: 'Polygon', coordinates: [[[x, 0], [x + 1, 0], [x + 1, 1], [x, 1], [x, 0]]] });
    const answer = (items) => ({ status: 200, body: JSON.stringify({ items }) });
    const good = [{ id: 'L', fp: sq(0), extra: 'e' }, { id: 'R', fp: JSON.stringify(sq(50)), extra: 'e' }];

    it('hands over only the fields a param references', async () => {
      const main = await makeRun([{ scenario: 'footed' }], {}, answer(good));
      const data = main.setup();
      expect(data.footed.sources.products.map((i) => Object.keys(i.fields))).toEqual([['footprint'], ['footprint']]);
    });

    it('drops items without the field or with a bad footprint, counts them and fails setup only when none is left', async () => {
      const bad = [{ id: 'nofp' }, { id: 'badfp', fp: { type: 'Point', coordinates: [1, 1] } }, { name: 'noid' }];
      const main = await makeRun([{ scenario: 'footed' }], {}, answer([...good, ...bad]));
      const data = main.setup();
      expect(data.footed.sources.products.map((i) => i.id)).toEqual(['L', 'R']);
      expect(data.footed.sourceStats).toEqual({ products: { items: 2, dropped: 3 } });
      const none = await makeRun([{ scenario: 'footed' }], {}, answer(bad));
      expect(() => none.setup()).toThrow('source "products": none of its 2 items has footprint as a usable value');
    });

    it('fails setup naming a picked id that was dropped', async () => {
      const main = await makeRun([{ scenario: 'footed', values: { product: ['L', 'badfp'] } }], {}, answer([...good, { id: 'badfp', fp: 'nope' }]));
      expect(() => main.setup()).toThrow('param "product": the source "products" lists badfp but without a usable value for footprint');
    });

    it('reports the item counts per source in the summary next to discovery', async () => {
      const main = await makeRun([{ scenario: 'footed' }], {}, answer([...good, { id: 'nofp' }]));
      main.setup();
      const { created } = await import('./stubs/k6-metrics.js');
      expect(created.get('item0_source_products_items').values).toEqual([2]);
      const out = main.handleSummary({ metrics: { item0_source_products_items: { values: { value: 2 } }, item0_source_products_dropped: { values: { value: 1 } } } });
      const summary = JSON.parse(Object.entries(out).find(([k]) => k.endsWith('summary.json'))[1]);
      expect(summary.restless.samplers.item0.discovery.sourceItems).toEqual({ products: { items: 2, dropped: 1 } });
    });

    it('fails setup with the sizes and the limit when the items are too big for the other pods', async () => {
      const ring = Array.from({ length: 60 }, (_, i) => [10 + Math.cos(i) * 0.123456789, 20 + Math.sin(i) * 0.123456789]);
      const fp = { type: 'Polygon', coordinates: [[...ring, ring[0]]] };
      const many = Array.from({ length: 1000 }, (_, i) => ({ id: `p${i}`, fp }));
      const env = { RESTLESS_BACKEND_URL: 'http://b', RESTLESS_RUN_ID: 'r1', RESTLESS_UPLOAD_TOKEN: 't', RESTLESS_START_GRACE_SEC: '60', RESTLESS_TERMINATION_GRACE_SEC: '30', RESTLESS_POD_COUNT: '2', JOB_COMPLETION_INDEX: '0' };
      const main = await makeRun([{ scenario: 'footed' }], env, answer(many));
      expect(() => main.setup()).toThrow(/^the setup data is \d+ bytes, over the 1048576 byte limit/);
    });

    it('keeps requests of each run item inside its own picked items, valid ones included', async () => {
      const main = await makeRun([{ scenario: 'footed', values: { product: ['L'] } }, { scenario: 'footed', values: { product: ['R'] } }], {}, answer(good));
      const data = main.setup();
      const inBox = (p, x) => p.longitude >= x && p.longitude <= x + 1 && p.latitude >= 0 && p.latitude <= 1;
      for (const [name, id, x] of [['item0', 'L', 0], ['item1', 'R', 50]]) {
        exec.scenario.name = name;
        seen.length = 0;
        for (let i = 0; i < 150; i++) main.iterate(data);
        const real = seen.filter((s) => s.id !== 0);
        expect(real.length).toBeGreaterThan(100);
        expect(real.every((s) => s.id === id && inBox(s.pt, x))).toBe(true);
      }
    });
  });
});
