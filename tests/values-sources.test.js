import { describe, it, expect, vi } from 'vitest';
import { rng, inside, pointIn, paramsFrom, newRequest, drawnIds, tagsAllowed } from '../scenarios/_lib/values.js';
import { SharedArray, reads, resetShared } from './stubs/k6-data.js';

const draw = (n, fn) => Array.from({ length: n }, fn);

// A "C" shape: the notch (x 4..10, y 3..7) is outside.
const concave = { type: 'Polygon', coordinates: [[[0, 0], [10, 0], [10, 3], [4, 3], [4, 7], [10, 7], [10, 10], [0, 10], [0, 0]]] };
const hole = { type: 'Polygon', coordinates: [[[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]], [[3, 3], [7, 3], [7, 7], [3, 7], [3, 3]]] };
const multi = { type: 'MultiPolygon', coordinates: [[[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]], [[[20, 20], [22, 20], [22, 22], [20, 22], [20, 20]]]] };

describe('pointIn', () => {
  it('stays inside a concave polygon', () => {
    const r = rng('s');
    for (const p of draw(500, () => pointIn(r, concave))) expect(inside(concave, p.longitude, p.latitude)).toBe(true);
  });
  it('reaches both arms of the concave polygon', () => {
    const r = rng('s');
    const ps = draw(500, () => pointIn(r, concave));
    expect(ps.some((p) => p.latitude < 3)).toBe(true);
    expect(ps.some((p) => p.latitude > 7)).toBe(true);
  });
  it('stays out of a hole', () => {
    const r = rng('s');
    for (const p of draw(500, () => pointIn(r, hole))) expect(p.longitude >= 3 && p.longitude <= 7 && p.latitude >= 3 && p.latitude <= 7).toBe(false);
  });
  it('reaches every part of a multipolygon and never the gap between', () => {
    const r = rng('s');
    const ps = draw(500, () => pointIn(r, multi));
    expect(ps.some((p) => p.longitude < 5)).toBe(true);
    expect(ps.some((p) => p.longitude > 15)).toBe(true);
    for (const p of ps) expect(inside(multi, p.longitude, p.latitude)).toBe(true);
  });
  it('accepts the footprint as a JSON string', () => {
    const p = pointIn(rng('s'), JSON.stringify(concave));
    expect(inside(concave, p.longitude, p.latitude)).toBe(true);
  });
  it('reaches both parts of a multipolygon split at the antimeridian', () => {
    const split = { type: 'MultiPolygon', coordinates: [[[[170, 0], [180, 0], [180, 5], [170, 5], [170, 0]]], [[[-180, 0], [-170, 0], [-170, 5], [-180, 5], [-180, 0]]]] };
    const r = rng('s');
    const ps = draw(400, () => pointIn(r, split));
    expect(ps.some((p) => p.longitude > 170)).toBe(true);
    expect(ps.some((p) => p.longitude < -170)).toBe(true);
    for (const p of ps) expect(inside(split, p.longitude, p.latitude)).toBe(true);
  });
  it('weights the parts of a multipolygon by their box area', () => {
    const big = { type: 'MultiPolygon', coordinates: [[[[0, 0], [9, 0], [9, 9], [0, 9], [0, 0]]], [[[50, 0], [51, 0], [51, 1], [50, 1], [50, 0]]]] };
    const r = rng('s');
    const small = draw(2000, () => pointIn(r, big)).filter((p) => p.longitude > 40).length;
    expect(small).toBeGreaterThan(5);
    expect(small).toBeLessThan(60);
  });
  it('throws when a sliver exhausts the tries', () => {
    const sliver = { type: 'Polygon', coordinates: [[[0, 0], [100, 100], [100, 100.0000001], [0, 0]]] };
    expect(() => pointIn(rng('s'), sliver)).toThrow('no point found inside the footprint');
  });
  it('refuses a footprint with an open or non-numeric ring', () => {
    expect(() => pointIn(rng('s'), { type: 'Polygon', coordinates: [[[0, 0], [1, 1]]] })).toThrow('Polygon or MultiPolygon');
    expect(() => pointIn(rng('s'), { type: 'Polygon', coordinates: [[['a', 0], [1, 0], [1, 1], ['a', 0]]] })).toThrow('Polygon or MultiPolygon');
  });
  it('refuses a geometry that is not a Polygon or MultiPolygon', () => {
    expect(() => pointIn(rng('s'), { type: 'Point', coordinates: [1, 2] })).toThrow('Polygon or MultiPolygon');
    expect(() => pointIn(rng('s'), 'not json')).toThrow('Polygon or MultiPolygon');
    expect(() => pointIn(rng('s'), undefined)).toThrow('Polygon or MultiPolygon');
  });
});

describe('paramsFrom with sources', () => {
  const sources = {
    products: [
      { id: 'a', label: 'A', fields: { footprint: concave, type: 'DSM' } },
      { id: 'b', label: 'B', fields: { footprint: JSON.stringify(multi), type: 'DTM' } },
      { id: 'c', label: 'C', fields: { footprint: hole, type: 'MIXED' } },
    ],
  };
  const manifest = {
    params: {
      product: { type: 'source', source: 'products' },
      point: { type: 'geo', within: 'product.footprint' },
      kind: { type: 'enum', from: 'product.type' },
    },
  };
  const footprintOf = { a: concave, b: multi, c: hole };
  const typeOf = { a: 'DSM', b: 'DTM', c: 'MIXED' };

  it('draws the ids evenly over all items when nothing is picked', () => {
    const p = paramsFrom(manifest, sources);
    const r = rng('s');
    const counts = { a: 0, b: 0, c: 0 };
    for (let i = 0; i < 3000; i++) {
      newRequest(p);
      counts[p.product(r)] += 1;
    }
    for (const n of Object.values(counts)) expect(Math.abs(n - 1000)).toBeLessThan(150);
  });
  it('draws only the picked items, evenly', () => {
    const p = paramsFrom(manifest, sources, { product: ['a', 'c'] });
    const r = rng('s');
    const counts = { a: 0, b: 0, c: 0 };
    for (let i = 0; i < 2000; i++) {
      newRequest(p);
      counts[p.product(r)] += 1;
    }
    expect(counts.b).toBe(0);
    expect(Math.abs(counts.a - 1000)).toBeLessThan(150);
  });
  it('gives within and from the item drawn for the same request, whatever the call order', () => {
    const p = paramsFrom(manifest, sources);
    const r = rng('s');
    for (let i = 0; i < 300; i++) {
      newRequest(p);
      const pt = i % 2 ? p.point(r) : undefined;
      const id = p.product(r);
      const point = pt ?? p.point(r);
      expect(inside(footprintOf[id], point.longitude, point.latitude)).toBe(true);
      expect(p.kind(r)).toBe(typeOf[id]);
      expect(p.product(r)).toBe(id);
    }
  });
  it('draws a new item for the next request', () => {
    const p = paramsFrom(manifest, sources);
    const r = rng('s');
    const ids = new Set(draw(60, () => (newRequest(p), p.product(r))));
    expect(ids.size).toBe(3);
  });
  it('exposes the items and which ids the run allows on the source param', () => {
    const p = paramsFrom(manifest, sources, { product: ['b'] });
    expect(p.product.items).toHaveLength(3);
    expect(p.product.allows('b')).toBe(true);
    expect(p.product.allows('a')).toBe(false);
  });
  it('still draws geo near and plain params without a request context', () => {
    const p = paramsFrom({ params: { n: { type: 'int', min: 1, max: 2 } } });
    expect(newRequest(p)).toBeUndefined();
    expect([1, 2]).toContain(p.n(rng('s')));
  });
  it('refuses a source param with no items, or whose picks match none', () => {
    expect(() => paramsFrom(manifest, {})).toThrow('product: no items for source "products"');
    expect(() => paramsFrom(manifest, sources, { product: ['zzz'] })).toThrow('product: none of the picked items is in source "products"');
  });
  it('refuses within or from that does not name a source param', () => {
    expect(() => paramsFrom({ params: { pt: { type: 'geo', within: 'nope.footprint' } } }, sources)).toThrow('pt: within must name a source param, got "nope"');
    expect(() => paramsFrom({ params: { k: { type: 'enum', from: 'nope.type' } } }, sources)).toThrow('k: from must name a source param, got "nope"');
  });
  it('fails clearly when the drawn item lacks the field', () => {
    const p = paramsFrom({ params: { product: manifest.params.product, k: { type: 'enum', from: 'product.missing' } } }, sources);
    expect(() => p.k(rng('s'))).toThrow('k: item');
  });
});

describe('tags and near within', () => {
  const left = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] };
  const right = { type: 'Polygon', coordinates: [[[50, 0], [51, 0], [51, 1], [50, 1], [50, 0]]] };
  const sources = { products: [{ id: 'L', label: 'L', fields: { footprint: left, type: 'DSM' } }, { id: 'R', label: 'R', fields: { footprint: right, type: 'DTM' } }] };
  const manifest = { params: { product: { type: 'source', source: 'products' }, point: { type: 'geo', within: 'product.footprint', nearDeg: 0.2 }, kind: { type: 'enum', from: 'product.type' } } };

  it('reports the ids drawn for the request', () => {
    const p = paramsFrom(manifest, sources);
    newRequest(p);
    expect(drawnIds(p)).toEqual({});
    const id = p.product(rng('s'));
    expect(drawnIds(p)).toEqual({ product: id });
    expect(drawnIds({})).toEqual({});
  });
  it('lets a tag pre-draw the item for within and from', () => {
    const p = paramsFrom(manifest, sources);
    const r = rng('s');
    for (let i = 0; i < 50; i++) {
      newRequest(p, { product: 'R' });
      expect(p.kind(r)).toBe('DTM');
      const q = p.point(r);
      expect(inside(right, q.longitude, q.latitude)).toBe(true);
    }
  });
  it('keeps near inside the drawn item footprint, also from a point right at its edge', () => {
    const p = paramsFrom(manifest, sources);
    const r = rng('s');
    for (let i = 0; i < 300; i++) {
      newRequest(p, { product: 'L' });
      const q = p.point.near(r, { latitude: 0.999, longitude: 0.999 });
      expect(inside(left, q.longitude, q.latitude)).toBe(true);
    }
  });
  it('falls back to a point inside the footprint when near keeps leaving it', () => {
    const p = paramsFrom(manifest, sources);
    const r = rng('s');
    newRequest(p, { product: 'L' });
    const q = p.point.near(r, { latitude: 40, longitude: 40 });
    expect(inside(left, q.longitude, q.latitude)).toBe(true);
  });
  it('tagsAllowed checks the tags against the picked items', () => {
    const p = paramsFrom(manifest, sources, { product: ['L'] });
    expect(tagsAllowed(p, { product: 'L' })).toBe(true);
    expect(tagsAllowed(p, { product: 'R' })).toBe(false);
    expect(tagsAllowed(p, {})).toBe(true);
    expect(tagsAllowed(p, undefined)).toBe(true);
  });
});

describe('paramsFrom over a plain array and a SharedArray', () => {
  const list = [
    { id: 'a', label: 'A', fields: { footprint: concave, type: 'DSM' } },
    { id: 'b', label: 'B', fields: { footprint: JSON.stringify(multi), type: 'DTM' } },
    { id: 'c', label: 'C', fields: { footprint: hole, type: 'MIXED' } },
  ];
  const manifest = {
    params: {
      product: { type: 'source', source: 'products' },
      point: { type: 'geo', within: 'product.footprint' },
      kind: { type: 'enum', from: 'product.type' },
    },
  };
  const variants = {
    'a plain array': () => ({ sources: { products: list }, index: {} }),
    'a SharedArray': () => {
      resetShared();
      return { sources: { products: new SharedArray('products', () => list) }, index: { products: { ids: list.map((i) => i.id) } } };
    },
  };

  const run = (make, values) => {
    const { sources, index } = make();
    const p = paramsFrom(manifest, sources, values, index);
    const r = rng('same');
    const out = [];
    for (let i = 0; i < 60; i++) {
      newRequest(p);
      out.push([p.point(r), p.product(r), p.kind(r)]);
    }
    return { p, out };
  };

  it.each(Object.keys(variants))('should draw identical values from %s as from a plain array', (name) => {
    expect(run(variants[name]).out).toEqual(run(variants['a plain array']).out);
    expect(run(variants[name], { product: ['b', 'c'] }).out).toEqual(run(variants['a plain array'], { product: ['b', 'c'] }).out);
  });

  it.each(Object.keys(variants))('should keep point and kind inside the item drawn, and honour picks and tags, from %s', (name) => {
    const { p, out } = run(variants[name], { product: ['b', 'c'] });
    for (const [pt, id, kind] of out) {
      expect(['b', 'c']).toContain(id);
      expect(kind).toBe({ b: 'DTM', c: 'MIXED' }[id]);
      expect(inside({ b: multi, c: hole }[id], pt.longitude, pt.latitude)).toBe(true);
    }
    expect(tagsAllowed(p, { product: 'b' })).toBe(true);
    expect(tagsAllowed(p, { product: 'a' })).toBe(false);
    newRequest(p, { product: 'c' });
    expect(drawnIds(p)).toEqual({ product: 'c' });
  });

  it('should read only the drawn item of a SharedArray, once per request', () => {
    const { sources, index } = variants['a SharedArray']();
    const p = paramsFrom(manifest, sources, undefined, index);
    const r = rng('s');
    reads.length = 0;
    for (let i = 0; i < 20; i++) {
      newRequest(p);
      p.point(r);
      p.kind(r);
      p.product(r);
    }
    expect(reads).toHaveLength(20);
  });

  it('should read the ids from the items only when the caller gives none', () => {
    const { sources } = variants['a SharedArray']();
    reads.length = 0;
    paramsFrom(manifest, sources);
    expect(reads).toHaveLength(3);
  });
});

describe('parsed footprints', () => {
  const manifest = { params: { product: { type: 'source', source: 'products' }, point: { type: 'geo', within: 'product.footprint' } } };
  const sources = { products: [{ id: 'a', label: 'A', fields: { footprint: JSON.stringify(concave) } }] };

  it('should parse a footprint string once per request and parse it again for the next one', () => {
    const p = paramsFrom(manifest, sources);
    const r = rng('s');
    const parse = vi.spyOn(JSON, 'parse');
    try {
      newRequest(p);
      for (let i = 0; i < 20; i++) p.point(r);
      expect(parse).toHaveBeenCalledTimes(1);
      newRequest(p);
      p.point(r);
      expect(parse).toHaveBeenCalledTimes(2);
    } finally {
      parse.mockRestore();
    }
  });
});
