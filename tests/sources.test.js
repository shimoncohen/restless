import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { rng, inside, newRequest, footprintBox } from '../scenarios/_lib/values.js';
import { pathGet, itemsFrom, MAX_ITEMS } from '../scenarios/_lib/items.js';
import { outsideAll, loadSources, prepareSources, checkValues, pickedFor, checkSetupSize, MAX_SETUP_BYTES } from '../scenarios/_lib/sources.js';
import { withQuery } from '../scenarios/_lib/context.js';
import { calls, responses } from './stubs/k6-http.js';

const source = { api: 'catalog', path: '/products', items: 'data.products', id: 'id', label: 'name', fields: { type: 'meta.type', first: 'tags[0]' } };

describe('pathGet', () => {
  const doc = { a: { b: [{ c: 1 }, { c: 2 }] }, list: [5] };
  it('follows names and array indexes', () => {
    expect(pathGet(doc, 'a.b[1].c')).toBe(2);
    expect(pathGet(doc, 'list[0]')).toBe(5);
  });
  it('returns the whole value for an empty path', () => {
    expect(pathGet(doc, '')).toBe(doc);
  });
  it('returns undefined for a path that finds nothing, without throwing', () => {
    expect(pathGet(doc, 'a.x.y')).toBeUndefined();
    expect(pathGet(doc, 'a.b[9].c')).toBeUndefined();
    expect(pathGet(null, 'a')).toBeUndefined();
  });
});

describe('itemsFrom', () => {
  const answer = (products) => ({ data: { products } });
  const from = (products, s = source) => itemsFrom(answer(products), s);
  it('maps id, label and fields', () => {
    expect(from([{ id: 'p1', name: 'One', meta: { type: 'DSM' }, tags: ['x'] }])).toEqual({ items: [{ id: 'p1', label: 'One', fields: { type: 'DSM', first: 'x' } }], skipped: 0 });
  });
  it('uses the id as label when the source has no label path or the item lacks it', () => {
    expect(from([{ id: 'p1' }]).items[0].label).toBe('p1');
    expect(from([{ id: 7 }], { ...source, label: undefined }).items[0].label).toBe('7');
  });
  it('leaves a field absent when its path finds nothing', () => {
    expect(from([{ id: 'p1' }]).items[0].fields).toEqual({});
  });
  it('skips and counts items without an id, with an id that is not a string or number, and repeated ids', () => {
    const out = from([{ name: 'no id' }, { id: 'a' }, { id: 'a' }, { id: { x: 1 } }, { id: null }, { id: true }, { id: NaN }, { id: 3 }]);
    expect(out.items.map((i) => i.id)).toEqual(['a', 3]);
    expect(out.skipped).toBe(6);
  });
  it('reads a single object at the items path as a one-item list', () => {
    expect(from({ id: 'only', name: 'Only', meta: { type: 'DTM' } })).toEqual({ items: [{ id: 'only', label: 'Only', fields: { type: 'DTM' } }], skipped: 0 });
  });
  it('throws a clear error when the items path is not a list', () => {
    expect(() => itemsFrom({}, source)).toThrow('items path "data.products" is not a list');
    expect(() => itemsFrom({ data: 'x' }, source)).toThrow('items path "data.products" is not a list');
    expect(() => itemsFrom({ data: { products: 'x' } }, source)).toThrow('is not a list');
  });
  it('reads a missing last key under an object as no items, as XML converted to JSON gives zero records', () => {
    expect(itemsFrom({ data: {} }, source)).toEqual({ items: [], skipped: 0 });
    expect(itemsFrom({ data: { products: null } }, source)).toEqual({ items: [], skipped: 0 });
  });
  it('returns an empty list for an empty answer list', () => {
    expect(from([])).toEqual({ items: [], skipped: 0 });
  });
  it('keeps only the first 1000 items', () => {
    const out = from(Array.from({ length: 1500 }, (_, i) => ({ id: `p${i}` })));
    expect(MAX_ITEMS).toBe(1000);
    expect(out.items).toHaveLength(1000);
    expect(out.items[999].id).toBe('p999');
  });
});

describe('outsideAll', () => {
  const square = (x, y) => ({ type: 'Polygon', coordinates: [[[x, y], [x + 10, y], [x + 10, y + 10], [x, y + 10], [x, y]]] });
  const area = { minLat: 0, maxLat: 30, minLon: 0, maxLon: 30 };
  const source = (footprints, boxes) => ({ items: footprints.map((footprint, i) => ({ id: i, fields: { footprint } })), boxes: boxes && { footprint: boxes } });
  it('stays outside every footprint, also one given as a JSON string', () => {
    const r = rng('s');
    const feet = [square(0, 0), JSON.stringify(square(10, 10))];
    for (let i = 0; i < 300; i++) {
      newRequest({});
      const p = outsideAll(r, source(feet), 'footprint', area);
      expect(inside(square(0, 0), p.longitude, p.latitude) || inside(square(10, 10), p.longitude, p.latitude)).toBe(false);
      expect(p.latitude >= 0 && p.latitude <= 30 && p.longitude >= 0 && p.longitude <= 30).toBe(true);
    }
  });
  it('throws when the footprints cover the whole area', () => {
    const feet = [square(-1, -1), square(-1, 9), square(-1, 19), square(9, -1), square(9, 9), square(9, 19), square(19, -1), square(19, 9), square(19, 19), square(-1, 29), square(9, 29), square(19, 29), square(29, -1), square(29, 9), square(29, 19), square(29, 29)];
    expect(() => outsideAll(rng('s'), source(feet), 'footprint', area)).toThrow('no point outside');
  });
  it('reads and parses only the items whose box holds the point, and draws the same points as without boxes', () => {
    const feet = [square(0, 0), square(10, 10), square(20, 20)].map((f) => JSON.stringify(f));
    const boxes = feet.map((f) => footprintBox(f));
    const withBoxes = source(feet, boxes);
    let reads = 0;
    withBoxes.items = new Proxy(withBoxes.items, { get: (t, k) => ((reads += /^\d+$/.test(String(k)) ? 1 : 0), t[k]) });
    const bare = source(feet);
    const a = rng('s');
    const b = rng('s');
    for (let i = 0; i < 100; i++) expect(outsideAll(a, withBoxes, 'footprint', area)).toEqual(outsideAll(b, bare, 'footprint', area));
    expect(reads).toBeLessThan(100 * 3);
  });
});

describe('loadSources', () => {
  const run = { runId: 'r1', targets: { catalog: 'http://cat/' } };
  const manifest = { sources: { products: { ...source, query: { limit: 5 } } } };
  beforeEach(() => {
    calls.length = 0;
    responses.length = 0;
  });
  const body = (products) => ({ status: 200, body: JSON.stringify({ data: { products } }) });

  it('reads each source from the target of its api with a 10 s timeout and the run header', () => {
    responses.push(body([{ id: 'p1' }]));
    expect(loadSources(run, manifest)).toEqual({ products: { items: [{ id: 'p1', label: 'p1', fields: {} }], skipped: 0 } });
    expect(calls[0].method).toBe('GET');
    expect(calls[0].args[0]).toBe('http://cat/products?limit=5');
    expect(calls[0].args[1]).toMatchObject({ timeout: 10000, headers: { Accept: 'application/json', 'X-Restless-Run-Id': 'r1' } });
  });
  it('sends a POST source with its JSON body', () => {
    responses.push(body([{ id: 'p1' }]));
    loadSources(run, { sources: { products: { ...source, method: 'POST', body: { q: 1 } } } });
    expect(calls[0].method).toBe('POST');
    expect(calls[0].args[1]).toBe('{"q":1}');
    expect(calls[0].args[2].headers['Content-Type']).toBe('application/json');
  });
  describe('auth', () => {
    const withAuth = (auth) => ({ sources: { products: { ...source, auth } } });
    afterEach(() => {
      globalThis.__ENV = {};
    });
    it('sends the run token in the declared header', () => {
      globalThis.__ENV = { RESTLESS_AUTH_TOKEN: 'made-up' };
      responses.push(body([{ id: 'p1' }]));
      loadSources(run, withAuth({ in: 'header', name: 'x-api-key' }));
      expect(calls[0].args[0]).toBe('http://cat/products');
      expect(calls[0].args[1].headers['x-api-key']).toBe('made-up');
    });
    it('sends the run token in the declared query parameter, after the source query', () => {
      globalThis.__ENV = { RESTLESS_AUTH_TOKEN: 'a b' };
      responses.push(body([{ id: 'p1' }]));
      loadSources(run, { sources: { products: { ...source, query: { limit: 5 }, auth: { in: 'query', name: 'token' } } } });
      expect(calls[0].args[0]).toBe('http://cat/products?limit=5&token=a%20b');
      expect(calls[0].args[1].headers).not.toHaveProperty('token');
    });
    it('sends no token to a source without auth', () => {
      globalThis.__ENV = { RESTLESS_AUTH_TOKEN: 'made-up' };
      responses.push(body([{ id: 'p1' }]));
      loadSources(run, manifest);
      expect(JSON.stringify(calls[0].args)).not.toContain('made-up');
    });
    it('keeps the token out of the error when k6 reports the URL', () => {
      globalThis.__ENV = { RESTLESS_AUTH_TOKEN: 'made-up' };
      responses.push({ status: 0, error: 'Get "http://cat/products?token=made-up": dial tcp: refused' });
      expect(() => loadSources(run, withAuth({ in: 'query', name: 'token' }))).toThrow(/token=\*\*\*/);
    });
    it('fails without calling the source when the token is not set', () => {
      globalThis.__ENV = {};
      expect(() => loadSources(run, withAuth({ in: 'header', name: 'x-api-key' }))).toThrow('source "products": declares auth but RESTLESS_AUTH_TOKEN is not set');
      expect(calls).toHaveLength(0);
    });
  });
  it('fails with the source name when the answer is not a success', () => {
    responses.push(503);
    expect(() => loadSources(run, manifest)).toThrow('source "products": catalog answered status 503');
  });
  it('fails when the answer is not JSON', () => {
    responses.push({ status: 200, body: '<html>' });
    expect(() => loadSources(run, manifest)).toThrow('source "products": the answer is not JSON');
  });
  it('fails when the source lists no item', () => {
    responses.push(body([]));
    expect(() => loadSources(run, manifest)).toThrow('source "products": lists no item');
  });
  it('fails when every item lacks a usable id', () => {
    responses.push(body([{ name: 'x' }, { id: {} }]));
    expect(() => loadSources(run, manifest)).toThrow('source "products": none of its 2 items has a usable id');
  });
  it('keeps a path that already has a query string', () => {
    responses.push(body([{ id: 'p1' }]));
    loadSources(run, { sources: { products: { ...source, path: '/products?type=a', query: { limit: 5 } } } });
    expect(calls[0].args[0]).toBe('http://cat/products?type=a&limit=5');
  });
  it('fails when no target is given for its api', () => {
    expect(() => loadSources({ ...run, targets: {} }, manifest)).toThrow('source "products": no target URL for api "catalog"');
  });
  it('does nothing for a manifest without sources', () => {
    expect(loadSources(run, {})).toEqual({});
    expect(calls).toHaveLength(0);
  });
});

describe('withQuery', () => {
  it('joins with ? or & and not twice', () => {
    expect(withQuery('http://x/p', { a: 1 })).toBe('http://x/p?a=1');
    expect(withQuery('http://x/p?z=1', { a: 1 })).toBe('http://x/p?z=1&a=1');
    expect(withQuery('http://x/p?', { a: 1 })).toBe('http://x/p?a=1');
    expect(withQuery('http://x/p?z=1&', { a: 1 })).toBe('http://x/p?z=1&a=1');
  });
});

describe('prepareSources', () => {
  const manifest = {
    params: { product: { type: 'source', source: 'products' }, point: { type: 'geo', within: 'product.footprint' }, kind: { type: 'enum', from: 'product.type' } },
  };
  const sq = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] };
  const item = (id, fields) => ({ id, label: String(id), fields });
  const loaded = (items, skipped = 0) => ({ products: { items, skipped } });

  it('keeps only the referenced fields', () => {
    const { sources } = prepareSources(manifest, loaded([item('a', { footprint: sq, type: 'DSM', extra: 'x'.repeat(100) })]));
    expect(sources.products[0].fields).toEqual({ footprint: sq, type: 'DSM' });
  });
  it('gives the box of each kept footprint, in item order, and none for a dropped item', () => {
    const wide = { type: 'MultiPolygon', coordinates: [[[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]], [[[20, 20], [22, 20], [22, 22], [20, 22], [20, 20]]]] };
    const { boxes } = prepareSources(manifest, loaded([item('a', { footprint: JSON.stringify(wide), type: 'T' }), item('bad', { footprint: '{x', type: 'T' }), item('b', { footprint: sq, type: 'T' })]));
    expect(boxes.products).toEqual({ footprint: [{ minLon: 0, maxLon: 22, minLat: 0, maxLat: 22 }, { minLon: 0, maxLon: 1, minLat: 0, maxLat: 1 }] });
  });
  it('keeps every field of a source that no param references', () => {
    const { sources } = prepareSources({ params: { product: manifest.params.product } }, loaded([item('a', { extra: 1 })]));
    expect(sources.products[0].fields).toEqual({});
  });
  it('drops items that lack a referenced field or hold an invalid footprint and counts them with the skipped ones', () => {
    const { sources, stats, droppedIds } = prepareSources(
      manifest,
      loaded([item('ok', { footprint: sq, type: 'T' }), item('nofield', { footprint: sq }), item('badshape', { footprint: { type: 'Point', coordinates: [1, 2] }, type: 'T' }), item('badjson', { footprint: '{x', type: 'T' }), item('open', { footprint: { type: 'Polygon', coordinates: [[[0, 0], [1, 1]]] }, type: 'T' })], 2),
    );
    expect(sources.products.map((i) => i.id)).toEqual(['ok']);
    expect(stats).toEqual({ products: { items: 1, dropped: 6 } });
    expect(droppedIds.products).toEqual(['nofield', 'badshape', 'badjson', 'open']);
  });
  it('fails when no item stays usable', () => {
    expect(() => prepareSources(manifest, loaded([item('a', { type: 'T' })]))).toThrow('source "products": none of its 1 items has footprint, type as a usable value');
  });
});

describe('checkValues', () => {
  const manifest = { params: { product: { type: 'source', source: 'products' }, point: { type: 'geo', within: 'product.footprint' } } };
  const sources = { products: [{ id: 'a' }, { id: 7 }] };
  it('accepts ids the source lists, compared as text', () => {
    expect(() => checkValues(manifest, sources, { product: ['a', '7'] })).not.toThrow();
  });
  it('fails naming the ids that are gone', () => {
    expect(() => checkValues(manifest, sources, { product: ['a', 'gone', 'x'] })).toThrow('param "product": the source "products" no longer lists gone, x');
  });
  it('fails naming a picked id that was dropped', () => {
    expect(() => checkValues(manifest, sources, { product: ['a', 'bad'] }, { products: ['bad'] })).toThrow('param "product": the source "products" lists bad but without a usable value for footprint');
  });
  it('accepts no values', () => {
    expect(() => checkValues(manifest, sources, undefined)).not.toThrow();
  });
  it('gives a reason, not a crash, for a param that is not a source param or a source that was not fetched', () => {
    expect(() => checkValues(manifest, sources, { nope: ['a'] })).toThrow('param "nope": not a source param of this scenario');
    expect(() => checkValues(manifest, sources, { point: ['a'] })).toThrow('param "point": not a source param');
    expect(() => checkValues(manifest, {}, { product: ['a'] })).toThrow('param "product": not a source param');
  });
});

describe('checkSetupSize', () => {
  const ring = Array.from({ length: 60 }, (_, i) => [10 + Math.cos(i) * 0.123456789, 20 + Math.sin(i) * 0.123456789]);
  const footprint = { type: 'Polygon', coordinates: [[...ring, ring[0]]] };
  const items = (n) => Array.from({ length: n }, (_, i) => ({ id: `product-${i}`, label: `Product ${i}`, fields: { footprint } }));

  it('passes setup data under the limit', () => {
    expect(() => checkSetupSize({ sampled: { pool: [], sources: { products: items(100) } } })).not.toThrow();
  });
  it('fails with the sizes and the limit for 1000 realistic footprints', () => {
    expect(MAX_SETUP_BYTES).toBe(1048576);
    expect(() => checkSetupSize({ sampled: { pool: [], sources: { products: items(1000) } } })).toThrow(/^the setup data is \d+ bytes, over the 1048576 byte limit for sharing it with the other pods$/);
  });
  it('measures the body handoff.js posts, with its {data} wrapper, at the byte limit', () => {
    const sized = (n) => ({ sampled: { sources: { s: [{ label: 'x'.repeat(n) }] } } });
    const fill = MAX_SETUP_BYTES - JSON.stringify({ data: sized(0) }).length;

    expect(JSON.stringify({ data: sized(fill) })).toHaveLength(MAX_SETUP_BYTES);
    expect(() => checkSetupSize(sized(fill))).not.toThrow();
    expect(() => checkSetupSize(sized(fill + 1))).toThrow(`the setup data is ${MAX_SETUP_BYTES + 1} bytes`);
  });
  it('counts bytes, not characters', () => {
    const wide = { sampled: { sources: { s: [{ label: 'é'.repeat(MAX_SETUP_BYTES / 2) }] } } };
    expect(() => checkSetupSize(wide)).toThrow('bytes');
  });
});

describe('pickedFor', () => {
  it('unions the picks of the scenario items and means "all" when any item picks nothing', () => {
    const items = [{ values: { p: ['a'] } }, { values: { p: ['b', 'a'] } }];
    expect(pickedFor(items)).toEqual({ p: ['a', 'b'] });
    expect(pickedFor([...items, {}])).toEqual({});
    expect(pickedFor([{}])).toEqual({});
  });
});
