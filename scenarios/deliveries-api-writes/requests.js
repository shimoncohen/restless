import { geoPoint } from '../_lib/values.js';
import { outsideAll } from '../_lib/sources.js';

const GLOBE = { minLat: -90, maxLat: 90, minLon: -180, maxLon: 180 };

// No delivery zone reaches this far south: [minLat, maxLat, minLon, maxLon].
export const NO_SERVICE_BOX = [-90, -85, -180, 180];

// k6 copies the setup data, and with it every kept input, into each VU, and near() seeds from one kept stop at a time.
export const KEEP_STOPS = 10;

// Small, because zones that cover most of the globe would otherwise cost every miss request thousands of point tests.
const OUTSIDE_TRIES = 50;

function missStop(rng, zone) {
  try {
    return outsideAll(rng, zone, 'area', GLOBE, OUTSIDE_TRIES);
  } catch {
    const [minLat, maxLat, minLon, maxLon] = NO_SERVICE_BOX;
    return geoPoint(rng, { minLat, maxLat, minLon, maxLon });
  }
}

const quotes = (res) => res.json('quotes');

// restless:begin POST /quotes
export const sampler = {
  explore: (rng, params) => ({
    stops: Array.from({ length: params.stops(rng) }, () => params.stop(rng)),
    service: params.service(rng),
  }),

  near: (rng, valid, params) => ({
    stops: Array.from({ length: params.stops(rng) }, () =>
      params.stop.near(rng, valid.stops[Math.floor(rng() * valid.stops.length)]),
    ),
    service: valid.service,
  }),

  miss: (rng, params) => ({
    stops: Array.from({ length: params.stops(rng) }, () => missStop(rng, params.zone)),
    service: params.service(rng),
  }),

  // A stop outside every zone gets 200 and a null price, not an error status.
  classify(res) {
    if (res.status !== 200) return 'error';
    let list;
    try {
      list = quotes(res);
    } catch {
      return 'error';
    }
    if (!Array.isArray(list) || list.length === 0) return 'error';
    return list.some((q) => typeof q?.price === 'number') ? 'valid' : 'miss';
  },

  // The answer lists the quotes in stop order.
  keep: (input, res) => ({
    stops: input.stops.filter((_, i) => typeof quotes(res)[i]?.price === 'number').slice(0, KEEP_STOPS),
    service: input.service,
  }),

  send: (ctx, input) =>
    ctx.send('POST', '/quotes', JSON.stringify(input), {
      headers: { 'Content-Type': 'application/json' },
      tags: { name: 'POST /quotes' },
    }),
};
// restless:end POST /quotes

// POST /quotes only prices the stops and stores nothing, so there is nothing to remove.
export function teardown() {}
