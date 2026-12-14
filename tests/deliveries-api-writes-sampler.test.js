import { describe, it, expect, beforeEach } from 'vitest';
import { parse } from 'yaml';
import { readFileSync } from 'node:fs';
import { sampler, NO_SERVICE_BOX, KEEP_STOPS } from '../scenarios/deliveries-api-writes/requests.js';
import { paramsFrom, rng, inside, newRequest } from '../scenarios/_lib/values.js';
import { itemsFrom } from '../scenarios/_lib/items.js';
import { prepareSources, loadSources } from '../scenarios/_lib/sources.js';
import { SharedArray, reads, resetShared } from './stubs/k6-data.js';
import { calls, responses } from './stubs/k6-http.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const manifest = parse(read('../scenarios/deliveries-api-writes/manifest.yaml'));
const answer = JSON.parse(read('./fixtures/zones-api-zones.json'));
const { sources, boxes } = prepareSources(manifest, { zones: itemsFrom(answer, manifest.sources.zones) });
const params = paramsFrom(manifest, sources);
const areas = sources.zones.map((i) => i.fields.area);
const inAnyZone = (p) => areas.some((a) => inside(a, p.longitude, p.latitude));
const reply = (status, quotes) => ({ status, json: () => quotes });
const globe = { type: 'Polygon', coordinates: [[[-180, -90], [180, -90], [180, 90], [-180, 90], [-180, -90]]] };
const globeZone = { id: 'g', label: 'g', fields: { service: 'standard', area: globe } };
const coveredParams = () => paramsFrom(manifest, { zones: [globeZone] });

describe('deliveries-api-writes sampler', () => {
  it('should call any priced stop valid, only unpriced stops a miss, and anything else an error', () => {
    expect(sampler.classify(reply(200, [{ price: 4.5 }, { price: 0 }]))).toBe('valid');
    expect(sampler.classify(reply(200, [{ price: 4.5 }, { price: null }]))).toBe('valid');
    expect(sampler.classify(reply(200, [{ price: 1 }, null]))).toBe('valid');
    expect(sampler.classify(reply(200, [{ price: null }, null]))).toBe('miss');
    expect(sampler.classify(reply(200, [null]))).toBe('miss');
    expect(sampler.classify(reply(400, undefined))).toBe('error');
    expect(sampler.classify(reply(200, undefined))).toBe('error');
    expect(sampler.classify(reply(200, []))).toBe('error');
    const throwing = () => {
      throw new Error('not json');
    };
    expect(sampler.classify({ status: 200, json: throwing })).toBe('error');
  });

  it('should explore 1 to 50 stops inside one zone, with that zone\'s service', () => {
    const r = rng('e');
    for (let i = 0; i < 40; i++) {
      newRequest(params);
      const { stops, service } = sampler.explore(r, params);
      expect(stops.length).toBeGreaterThanOrEqual(1);
      expect(stops.length).toBeLessThanOrEqual(50);
      const owner = sources.zones.find((z) => stops.every((p) => inside(z.fields.area, p.longitude, p.latitude)));
      expect(owner?.fields.service).toBe(service);
    }
  });

  it('should keep only the stops that got a price', () => {
    const stops = [{ latitude: 1, longitude: 1 }, { latitude: 2, longitude: 2 }, { latitude: 3, longitude: 3 }];
    const res = reply(200, [{ price: null }, { price: 2 }, { price: 3 }]);

    expect(sampler.keep({ stops, service: 'standard' }, res)).toEqual({ stops: stops.slice(1), service: 'standard' });
  });

  it('should keep at most KEEP_STOPS stops, the first ones that got a price', () => {
    const stops = Array.from({ length: 30 }, (_, i) => ({ latitude: i / 10, longitude: 1 }));
    const res = reply(200, stops.map((_, i) => ({ price: i === 0 ? null : i })));

    expect(sampler.keep({ stops, service: 'express' }, res)).toEqual({
      stops: stops.slice(1, 1 + KEEP_STOPS),
      service: 'express',
    });
  });

  it('should draw 1 to 50 near stops, each close to a kept stop and inside its zone, with its service', () => {
    const kept = [{ latitude: 15, longitude: 15 }, { latitude: 15.4, longitude: 15.2 }];
    const within = (a, b) => Math.abs(a - b) <= 0.05;
    const closeToKept = (p) => kept.some((k) => within(p.latitude, k.latitude) && within(p.longitude, k.longitude));
    const r = rng('n');
    const lengths = new Set();
    for (let i = 0; i < 30; i++) {
      newRequest(params, { zone: sources.zones[0].id });
      const near = sampler.near(r, { stops: kept, service: 'standard' }, params);
      lengths.add(near.stops.length);
      expect(near.service).toBe('standard');
      expect(near.stops.length).toBeLessThanOrEqual(50);
      for (const p of near.stops) {
        expect(closeToKept(p)).toBe(true);
        expect(inside(sources.zones[0].fields.area, p.longitude, p.latitude)).toBe(true);
      }
    }
    expect(lengths.size).toBeGreaterThan(1);
  });

  it('should put miss stops outside every zone', () => {
    const r = rng('m');
    for (let i = 0; i < 20; i++) {
      for (const p of sampler.miss(r, params).stops) expect(inAnyZone(p)).toBe(false);
    }
  });

  it('should draw the same miss stops with boxes as without, and read far fewer items', () => {
    const run = (index) => {
      resetShared();
      const shared = new SharedArray('deliveries/zones', () => sources.zones);
      const p = paramsFrom(manifest, { zones: shared }, undefined, index);
      const r = rng('b');
      reads.length = 0;
      const out = [];
      for (let i = 0; i < 5; i++) {
        newRequest(p);
        out.push(sampler.miss(r, p));
      }
      return { out, read: reads.length };
    };
    const ids = sources.zones.map((i) => i.id);
    const without = run({ zones: { ids } });
    const withBoxes = run({ zones: { ids, boxes: boxes.zones } });

    expect(withBoxes.out).toEqual(without.out);
    expect(withBoxes.read).toBeLessThan(without.read / 5);
  });

  it('should keep the no-service box outside every fixture zone', () => {
    const [minLat, maxLat, minLon, maxLon] = NO_SERVICE_BOX;
    const overlaps = (b) => b.minLat <= maxLat && b.maxLat >= minLat && b.minLon <= maxLon && b.maxLon >= minLon;

    expect(boxes.zones.area.filter(overlaps)).toEqual([]);
  });

  it('should give up on a globe-covering zone after a few tries per stop and use the no-service box', () => {
    let draws = 0;
    const r = rng('g');
    const { stops } = sampler.miss(() => (draws++, r()), coveredParams());
    const [minLat, maxLat, minLon, maxLon] = NO_SERVICE_BOX;

    // 50 tries of two draws each, then the box draws, per stop; 1000 tries would be ten times that.
    expect(draws).toBeLessThanOrEqual(stops.length * (50 * 2 + 10) + 10);
    for (const p of stops) {
      expect(p.latitude >= minLat && p.latitude <= maxLat && p.longitude >= minLon && p.longitude <= maxLon).toBe(true);
    }
  });
});

describe('deliveries-api-writes zones source', () => {
  const run = { runId: 'r1', targets: { 'zones-api': 'http://zones.test:8080' } };
  beforeEach(() => {
    calls.length = 0;
    responses.length = 0;
  });

  it('should send the zones API exactly the request the recorded answer came from', () => {
    responses.push({ status: 200, body: JSON.stringify(answer) });
    loadSources(run, manifest);
    const url = new URL(calls[0].args[0]);

    expect(url.origin).toBe('http://zones.test:8080');
    expect({ method: calls[0].method, path: url.pathname, query: Object.fromEntries(url.searchParams) }).toEqual(
      JSON.parse(read('./fixtures/zones-api-zones.request.json')),
    );
    expect(calls[0].args[1].headers).not.toHaveProperty('Authorization');
  });

  it('should list the zones with id, name as label, service and area, and drop one whose area is not JSON', () => {
    const broken = { ...answer.data.zones[0], id: 'broken', name: 'BROKEN', area: '{not json' };
    const withBroken = { data: { ...answer.data, zones: [...answer.data.zones, broken] } };
    responses.push({ status: 200, body: JSON.stringify(withBroken) });
    const loaded = loadSources(run, manifest);
    const { sources: kept, stats } = prepareSources(manifest, loaded);

    expect(loaded.zones.items.map((i) => i.label)).toEqual(['north-zone', 'south-zone', 'BROKEN']);
    expect(kept.zones.map((i) => i.fields.service)).toEqual(['standard', 'express']);
    expect(stats.zones).toEqual({ items: 2, dropped: 1 });
  });

  it('should read an answer with a single zone given as an object', () => {
    responses.push({ status: 200, body: read('./fixtures/zones-api-zones-single.json') });

    expect(loadSources(run, manifest).zones.items.map((i) => i.label)).toEqual(['north-zone']);
  });

  it('should fail with the reason when the answer has no zones', () => {
    responses.push({ status: 200, body: '{"error":{"code":"InvalidParameterValue"}}' });

    expect(() => loadSources(run, manifest)).toThrow('source "zones": items path');
  });
});
