import { describe, it, expect } from 'vitest';
import { rng, oneOf, num, int, listOf, geoPoint, nearPoint, paramsFrom, checkParams } from '../scenarios/_lib/values.js';

const draw = (n, fn) => Array.from({ length: n }, fn);

describe('rng', () => {
  it('gives the same sequence for the same seed and another one for another seed', () => {
    const a = draw(5, rng('run-1:1'));
    expect(draw(5, rng('run-1:1'))).toEqual(a);
    expect(draw(5, rng('run-1:2'))).not.toEqual(a);
  });

  it('stays within [0, 1)', () => {
    for (const x of draw(1000, rng('s'))) expect(x >= 0 && x < 1).toBe(true);
  });
});

describe('oneOf', () => {
  it('reaches every value', () => {
    const r = rng('s');
    expect(new Set(draw(200, () => oneOf(r, ['DSM', 'DTM', 'MIXED'])))).toEqual(new Set(['DSM', 'DTM', 'MIXED']));
  });
});

describe('num and int', () => {
  it('num stays within its limits', () => {
    const r = rng('s');
    for (const x of draw(500, () => num(r, -2.5, 3))) expect(x >= -2.5 && x <= 3).toBe(true);
  });

  it('int stays within its limits and reaches both ends', () => {
    const r = rng('s');
    const xs = draw(500, () => int(r, 1, 4));
    expect(xs.every(Number.isInteger)).toBe(true);
    expect(new Set(xs)).toEqual(new Set([1, 2, 3, 4]));
  });

  it('int with equal limits returns that value', () => {
    expect(int(rng('s'), 7, 7)).toBe(7);
  });
});

describe('listOf', () => {
  it('has a length within the limits, filled by the generator', () => {
    const r = rng('s');
    const lengths = draw(300, () => listOf(r, { min: 1, max: 5 }, () => 'x').length);
    expect(Math.min(...lengths)).toBe(1);
    expect(Math.max(...lengths)).toBe(5);
  });
});

describe('geoPoint', () => {
  it('stays inside the area', () => {
    const r = rng('s');
    const area = { minLat: 30, maxLat: 31, minLon: 34, maxLon: 36 };
    for (const p of draw(300, () => geoPoint(r, area))) {
      expect(p.latitude >= 30 && p.latitude <= 31).toBe(true);
      expect(p.longitude >= 34 && p.longitude <= 36).toBe(true);
    }
  });

  it('covers the whole globe without an area', () => {
    const r = rng('s');
    for (const p of draw(300, () => geoPoint(r))) {
      expect(Math.abs(p.latitude)).toBeLessThanOrEqual(90);
      expect(Math.abs(p.longitude)).toBeLessThanOrEqual(180);
    }
  });
});

describe('nearPoint', () => {
  it('stays within nearDeg of the point away from the edges', () => {
    const r = rng('s');
    for (const p of draw(300, () => nearPoint(r, { latitude: 10, longitude: 20 }, 0.05))) {
      expect(Math.abs(p.latitude - 10)).toBeLessThanOrEqual(0.05);
      expect(Math.abs(p.longitude - 20)).toBeLessThanOrEqual(0.05);
    }
  });

  it('clamps latitude at the poles', () => {
    const r = rng('s');
    for (const lat of [90, -90]) {
      for (const p of draw(300, () => nearPoint(r, { latitude: lat, longitude: 0 }, 1))) expect(Math.abs(p.latitude)).toBeLessThanOrEqual(90);
    }
  });

  it('wraps longitude across the antimeridian', () => {
    const r = rng('s');
    const out = draw(300, () => nearPoint(r, { latitude: 0, longitude: 180 }, 1));
    for (const p of out) expect(p.longitude >= -180 && p.longitude <= 180).toBe(true);
    expect(out.some((p) => p.longitude < 0)).toBe(true);
    expect(out.some((p) => p.longitude > 0)).toBe(true);
  });
});

describe('paramsFrom', () => {
  const manifest = {
    params: {
      productType: { type: 'enum', values: ['DSM', 'DTM'] },
      depth: { type: 'number', min: 0, max: 1 },
      count: { type: 'int', min: 2, max: 3 },
      points: { type: 'list', min: 1, max: 4 },
      point: { type: 'geo', minLat: 10, maxLat: 11, minLon: 20, maxLon: 21, nearDeg: 0.5 },
    },
  };

  it('builds a generator per declared param', () => {
    const p = paramsFrom(manifest);
    const r = rng('s');
    expect(['DSM', 'DTM']).toContain(p.productType(r));
    const d = p.depth(r);
    expect(d >= 0 && d <= 1).toBe(true);
    expect([2, 3]).toContain(p.count(r));
    const n = p.points(r);
    expect(Number.isInteger(n) && n >= 1 && n <= 4).toBe(true);
    const g = p.point(r);
    expect(g.latitude >= 10 && g.latitude <= 11).toBe(true);
    const near = p.point.near(r, g);
    expect(Math.abs(near.latitude - g.latitude)).toBeLessThanOrEqual(0.5);
  });

  it('is empty without params', () => {
    expect(paramsFrom({})).toEqual({});
  });

  it('refuses an unknown param type', () => {
    expect(() => paramsFrom({ params: { x: { type: 'color' } } })).toThrow(/x: unknown param type "color"/);
  });
});

describe('checkParams', () => {
  const bad = (params) => () => checkParams({ params });

  it.each([
    [{ x: { type: 'color' } }, /x: unknown param type "color"/],
    [{ x: { type: 'number', min: 5, max: 1 } }, /x: min 5 is above max 1/],
    [{ x: { type: 'int', min: 1.5, max: 3 } }, /x: min and max must be integers/],
    [{ x: { type: 'list', min: 1, max: 2.5 } }, /x: min and max must be integers/],
    [{ x: { type: 'geo', within: 'p.footprint' }, p: { type: 'int', min: 1, max: 2 } }, /x: within must name a source param, got "p"/],
    [{ x: { type: 'enum', values: [1], from: 'nope.f' } }, /x: from must name a source param, got "nope"/],
  ])('refuses a bad declaration without any source items: %j', (params, message) => {
    expect(bad(params)).toThrow(message);
  });

  it('accepts a good declaration and a manifest without params', () => {
    expect(() => checkParams({})).not.toThrow();
    expect(() => checkParams({ params: { n: { type: 'int', min: 1, max: 2 }, p: { type: 'source', source: 's' }, g: { type: 'geo', within: 'p.fp' } } })).not.toThrow();
  });
});

describe('rng quality', () => {
  it('spreads 100k draws evenly over 10 buckets', () => {
    const r = rng('uniform');
    const buckets = Array(10).fill(0);
    for (let i = 0; i < 100000; i++) buckets[Math.floor(r() * 10)] += 1;
    for (const b of buckets) expect(Math.abs(b - 10000)).toBeLessThan(500);
  });

  it('gives neighbouring seeds different, non-overlapping streams', () => {
    const a = draw(1000, rng('a:1'));
    const b = new Set(draw(1000, rng('a:2')));
    expect(a.filter((x) => b.has(x))).toEqual([]);
  });
});

describe('nearPoint inside a declared area', () => {
  it('clamps to the area and does not wrap', () => {
    const area = { minLat: 10, maxLat: 11, minLon: 20, maxLon: 21 };
    const r = rng('s');
    for (const p of draw(500, () => nearPoint(r, { latitude: 10, longitude: 21 }, 1, area))) {
      expect(p.latitude >= 10 && p.latitude <= 11).toBe(true);
      expect(p.longitude >= 20 && p.longitude <= 21).toBe(true);
    }
  });

  it('paramsFrom geo near stays in the declared area', () => {
    const p = paramsFrom({ params: { pt: { type: 'geo', minLat: 0, maxLat: 1, minLon: 179, maxLon: 180, nearDeg: 2 } } }).pt;
    const r = rng('s');
    for (const q of draw(300, () => p.near(r, { latitude: 1, longitude: 180 }))) {
      expect(q.latitude >= 0 && q.latitude <= 1).toBe(true);
      expect(q.longitude >= 179 && q.longitude <= 180).toBe(true);
    }
  });
});

describe('paramsFrom validation', () => {
  const bad = (param) => () => paramsFrom({ params: { x: param } });

  it('refuses min above max', () => {
    expect(bad({ type: 'number', min: 2, max: 1 })).toThrow(/x: min 2 is above max 1/);
    expect(bad({ type: 'int', min: 5, max: 4 })).toThrow(/x: min 5 is above max 4/);
    expect(bad({ type: 'list', min: 3, max: 2 })).toThrow(/x: min 3 is above max 2/);
  });

  it('refuses a latitude or longitude range turned around', () => {
    expect(bad({ type: 'geo', minLat: 5, maxLat: 4 })).toThrow(/x: minLat 5 is above maxLat 4/);
    expect(bad({ type: 'geo', minLon: 5, maxLon: 4 })).toThrow(/x: minLon 5 is above maxLon 4/);
  });

  it('refuses non-integer int and list bounds', () => {
    expect(bad({ type: 'int', min: 1.5, max: 3 })).toThrow(/x: min and max must be integers/);
    expect(bad({ type: 'list', min: 1, max: 2.5 })).toThrow(/x: min and max must be integers/);
  });

  it('accepts equal bounds', () => {
    expect(() => paramsFrom({ params: { x: { type: 'int', min: 2, max: 2 } } })).not.toThrow();
  });
});
