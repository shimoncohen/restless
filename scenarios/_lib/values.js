const DEFAULT_NEAR_DEG = 0.05;
const GLOBE = { minLat: -90, maxLat: 90, minLon: -180, maxLon: 180 };

// mulberry32 over a 32-bit FNV-1a hash of the seed text.
export function rng(seedText) {
  let h = 2166136261;
  for (const ch of String(seedText)) h = Math.imul(h ^ ch.codePointAt(0), 16777619);
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const oneOf = (r, values) => values[Math.floor(r() * values.length)];
export const num = (r, min, max) => min + r() * (max - min);
export const int = (r, min, max) => min + Math.floor(r() * (max - min + 1));
export const listOf = (r, { min, max }, gen) => Array.from({ length: int(r, min, max) }, () => gen(r));

export function geoPoint(r, area = GLOBE) {
  return { latitude: num(r, area.minLat, area.maxLat), longitude: num(r, area.minLon, area.maxLon) };
}

const clamp = (x, min, max) => Math.min(max, Math.max(min, x));

// Wraps across the antimeridian only for a full-globe area; a declared area is a hard limit.
export function nearPoint(r, point, nearDeg = DEFAULT_NEAR_DEG, area = GLOBE) {
  const latitude = clamp(point.latitude + num(r, -nearDeg, nearDeg), area.minLat, area.maxLat);
  let longitude = point.longitude + num(r, -nearDeg, nearDeg);
  if (area.minLon === GLOBE.minLon && area.maxLon === GLOBE.maxLon) {
    if (longitude > 180) longitude -= 360;
    else if (longitude < -180) longitude += 360;
  } else longitude = clamp(longitude, area.minLon, area.maxLon);
  return { latitude, longitude };
}

const BAD_FOOTPRINT = 'a footprint must be a GeoJSON Polygon or MultiPolygon with closed rings of finite [lon, lat] pairs';

const validRing = (ring) => Array.isArray(ring) && ring.length >= 4 && ring.every((c) => Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1]));

export function boxOf(rings) {
  const box = { minLon: Infinity, maxLon: -Infinity, minLat: Infinity, maxLat: -Infinity };
  for (const [lon, lat] of rings[0]) {
    box.minLon = Math.min(box.minLon, lon);
    box.maxLon = Math.max(box.maxLon, lon);
    box.minLat = Math.min(box.minLat, lat);
    box.maxLat = Math.max(box.maxLat, lat);
  }
  return box;
}

function parse(footprint) {
  let g = footprint;
  if (typeof g === 'string') {
    try {
      g = JSON.parse(g);
    } catch {
      g = undefined;
    }
  }
  const polys = g?.type === 'Polygon' ? [g.coordinates] : g?.type === 'MultiPolygon' ? g.coordinates : undefined;
  if (!Array.isArray(polys) || polys.length === 0) throw new Error(BAD_FOOTPRINT);
  return polys.map((rings) => {
    if (!Array.isArray(rings) || rings.length === 0 || !rings.every(validRing)) throw new Error(BAD_FOOTPRINT);
    return { rings, box: boxOf(rings) };
  });
}

// A parsed footprint lives for one request: newRequest clears it, so a VU never holds the parsed polygons of every product.
const parsed = new Map();

function polygonsOf(footprint) {
  let polys = parsed.get(footprint);
  if (!polys) {
    polys = parse(footprint);
    parsed.set(footprint, polys);
  }
  return polys;
}

// The box around every part, or undefined for a footprint that is not a valid GeoJSON Polygon or MultiPolygon.
export function footprintBox(footprint) {
  try {
    const boxes = parse(footprint).map((p) => p.box);
    return {
      minLon: Math.min(...boxes.map((b) => b.minLon)),
      maxLon: Math.max(...boxes.map((b) => b.maxLon)),
      minLat: Math.min(...boxes.map((b) => b.minLat)),
      maxLat: Math.max(...boxes.map((b) => b.maxLat)),
    };
  } catch {
    return undefined;
  }
}

export const inBox = (b, lon, lat) => lon >= b.minLon && lon <= b.maxLon && lat >= b.minLat && lat <= b.maxLat;

// Even-odd over every ring, so a hole is outside.
function insidePolygon({ rings, box }, lon, lat) {
  if (!inBox(box, lon, lat)) return false;
  let odd = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) odd = !odd;
    }
  }
  return odd;
}

export const inside = (footprint, lon, lat) => polygonsOf(footprint).some((poly) => insidePolygon(poly, lon, lat));

const MAX_TRIES = 10000;

// Each part is drawn in its own box, so parts far apart (across the antimeridian) cost no extra tries.
export function pointIn(r, footprint) {
  const polys = polygonsOf(footprint);
  const weights = polys.map(({ box: b }) => (b.maxLon - b.minLon) * (b.maxLat - b.minLat));
  const total = weights.reduce((a, w) => a + w, 0);
  for (let i = 0; i < MAX_TRIES; i++) {
    let k = 0;
    if (total > 0) {
      let x = r() * total;
      while (k < polys.length - 1 && x >= weights[k]) x -= weights[k++];
    } else k = Math.floor(r() * polys.length);
    const p = geoPoint(r, polys[k].box);
    if (insidePolygon(polys[k], p.longitude, p.latitude)) return p;
  }
  throw new Error('no point found inside the footprint');
}

const NEAR_TRIES = 10;

const integers = (p) => Number.isInteger(p.min) && Number.isInteger(p.max);

const BUILDERS = {
  enum: (p, name, c) => {
    const [src, field] = p.from ? p.from.split('.') : [];
    return p.from ? (r) => c.fieldOf(name, src, field, r) : (r) => oneOf(r, p.values);
  },
  source: (p, name, c) => {
    const gen = (r) => c.itemOf(name, r).id;
    Object.assign(gen, c.pools[name].view);
    return gen;
  },
  number: (p) => (r) => num(r, p.min, p.max),
  int: (p) => (r) => int(r, p.min, p.max),
  list: (p) => {
    const listLength = (r) => int(r, p.min, p.max);
    return listLength;
  },
  geo: (p, name, c) => {
    const area = { ...GLOBE, ...p };
    const [src, field] = p.within ? p.within.split('.') : [];
    const gen = p.within ? (r) => pointIn(r, c.fieldOf(name, src, field, r)) : (r) => geoPoint(r, area);
    gen.near = (r, point) => {
      if (!p.within) return nearPoint(r, point, p.nearDeg, area);
      const footprint = c.fieldOf(name, src, field, r);
      for (let i = 0; i < NEAR_TRIES; i++) {
        const q = nearPoint(r, point, p.nearDeg, area);
        if (inside(footprint, q.longitude, q.latitude)) return q;
      }
      return pointIn(r, footprint);
    };
    return gen;
  },
};

function checkParam(name, p, params) {
  const fail = (m) => {
    throw new Error(`${name}: ${m}`);
  };
  for (const key of ['within', 'from']) {
    if (p[key] !== undefined && params[p[key].split('.')[0]]?.type !== 'source') fail(`${key} must name a source param, got "${p[key].split('.')[0]}"`);
  }
  if (p.type === 'int' || p.type === 'list') {
    if (!integers(p)) fail('min and max must be integers');
  }
  if (p.min > p.max) fail(`min ${p.min} is above max ${p.max}`);
  if (p.minLat > p.maxLat) fail(`minLat ${p.minLat} is above maxLat ${p.maxLat}`);
  if (p.minLon > p.maxLon) fail(`minLon ${p.minLon} is above maxLon ${p.maxLon}`);
}

// Runs at k6 init, so a bad declaration fails `k6 inspect` and the run's start, not the first request.
export function checkParams(manifest) {
  const decl = manifest.params ?? {};
  for (const [name, p] of Object.entries(decl)) {
    if (!Object.prototype.hasOwnProperty.call(BUILDERS, p.type)) throw new Error(`${name}: unknown param type "${p.type}"`);
    checkParam(name, p, decl);
  }
}

const NEW_REQUEST = Symbol('newRequest');
const DRAWN = Symbol('drawn');
// tags ({param: id}) pre-draw the items a pooled value came from.
export const newRequest = (params, tags) => params[NEW_REQUEST]?.(tags);
export const drawnIds = (params) => params[DRAWN]?.() ?? {};
export const tagsAllowed = (params, tags) => Object.entries(tags ?? {}).every(([k, id]) => !params[k]?.allows || params[k].allows(id));

// sources[name] needs only length and [i] (a k6 SharedArray gives no more, and each [i] is a fresh copy), so an item is read only when drawn.
// index[name] = { ids, boxes } lets the caller supply ids and per-footprint-field boxes without reading every item.
export function paramsFrom(manifest, sources = {}, values = {}, index = {}) {
  checkParams(manifest);
  const decl = manifest.params ?? {};
  const pools = {};
  const drawn = {};
  for (const [name, p] of Object.entries(decl)) {
    if (p.type !== 'source') continue;
    const all = sources[p.source];
    if (!all || all.length === 0) throw new Error(`${name}: no items for source "${p.source}"`);
    const ids = (index[p.source]?.ids ?? Array.from({ length: all.length }, (_, i) => all[i].id)).map(String);
    const indexOf = new Map(ids.map((id, i) => [id, i]));
    const picked = values[name]?.length ? new Set(values[name].map(String)) : undefined;
    const allowed = ids.flatMap((id, i) => (!picked || picked.has(id) ? [i] : []));
    if (allowed.length === 0) throw new Error(`${name}: none of the picked items is in source "${p.source}"`);
    const allowedIds = new Set(allowed.map((i) => ids[i]));
    pools[name] = { all, indexOf, allowed, view: { items: all, boxes: index[p.source]?.boxes, allows: (id) => allowedIds.has(String(id)) } };
  }
  const c = {
    pools,
    itemOf: (src, r) => (drawn[src] ??= pools[src].all[oneOf(r, pools[src].allowed)]),
    fieldOf(name, src, field, r) {
      const item = c.itemOf(src, r);
      if (item.fields?.[field] === undefined) throw new Error(`${name}: item "${item.id}" has no field "${field}"`);
      return item.fields[field];
    },
  };
  const out = Object.fromEntries(
    Object.entries(decl).map(([name, p]) => {
      return [name, BUILDERS[p.type](p, name, c)];
    }),
  );
  const reset = (tags = {}) => {
    Object.keys(drawn).forEach((k) => delete drawn[k]);
    parsed.clear();
    for (const [k, id] of Object.entries(tags)) {
      const at = pools[k]?.indexOf.get(String(id));
      if (at !== undefined) drawn[k] = pools[k].all[at];
    }
  };
  Object.defineProperty(out, NEW_REQUEST, { value: reset });
  Object.defineProperty(out, DRAWN, { value: () => Object.fromEntries(Object.entries(drawn).map(([k, i]) => [k, i.id])) });
  return out;
}
