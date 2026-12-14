import http from 'k6/http';
import { SharedArray } from 'k6/data';
import { geoPoint, inside, inBox } from './values.js';
import { withQuery } from './context.js';
import { PROBE_TIMEOUT_MS } from './sampling.js';
import { itemsFrom, referencedFields, prepareSources, checkValues } from './items.js';

export { prepareSources, checkValues };

const MAX_TRIES = 1000;
// Must match MAX_SETUP_BYTES in app/backend/src/results/models/handoff.ts.
export const MAX_SETUP_BYTES = 1048576;

// source is the source param (params.product): its items and, when known, the box of each item's footprint, so an item
// whose box misses the point is never read or parsed.
export function outsideAll(r, source, field, area, tries = MAX_TRIES) {
  const { items } = source;
  const boxes = source.boxes?.[field];
  for (let i = 0; i < tries; i++) {
    const p = geoPoint(r, area);
    let covered = false;
    for (let k = 0; k < items.length && !covered; k++) {
      if (boxes && !inBox(boxes[k], p.longitude, p.latitude)) continue;
      covered = inside(items[k].fields[field], p.longitude, p.latitude);
    }
    if (!covered) return p;
  }
  throw new Error('no point outside every footprint found in the area');
}

// A source is not the scenario's own API: the run token goes to it only when the source declares auth.
export function loadSources(run, manifest) {
  const out = {};
  for (const [name, source] of Object.entries(manifest.sources ?? {})) {
    let secret;
    // k6 puts the request URL, query included, in res.error.
    const fail = (m) => {
      throw new Error(`source "${name}": ${secret ? m.split(secret).join('***') : m}`);
    };
    const base = run.targets?.[source.api];
    if (typeof base !== 'string') fail(`no target URL for api "${source.api}"`);
    const headers = { Accept: 'application/json', 'X-Restless-Run-Id': run.runId };
    const query = { ...(source.query ?? {}) };
    if (source.auth) {
      const token = __ENV.RESTLESS_AUTH_TOKEN;
      if (!token) fail('declares auth but RESTLESS_AUTH_TOKEN is not set');
      secret = token;
      if (source.auth.in === 'header') headers[source.auth.name] = token;
      else query[source.auth.name] = token;
    }
    const url = withQuery(base.replace(/\/$/, '') + source.path, query);
    const tags = { restless_run: run.runId, name: `source ${name}`, restless_kind: 'source' };
    const params = { timeout: PROBE_TIMEOUT_MS, headers, tags };
    let res;
    if (source.method === 'POST') {
      headers['Content-Type'] = 'application/json';
      res = http.post(url, JSON.stringify(source.body ?? {}), params);
    } else res = http.get(url, params);
    if (res.status < 200 || res.status >= 300) fail(`${source.api} answered status ${res.status} ${res.error ?? ''}`.trim());
    let answer;
    try {
      answer = JSON.parse(res.body);
    } catch {
      fail('the answer is not JSON');
    }
    let found;
    try {
      found = itemsFrom(answer, source);
    } catch (err) {
      fail(err.message);
    }
    if (found.items.length === 0) fail(found.skipped > 0 ? `none of its ${found.skipped} items has a usable id` : 'lists no item');
    out[name] = found;
  }
  return out;
}

function utf8Length(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c < 0xe000 ? 2 : 3;
  }
  return n;
}

// The backend refuses a larger body (413), which would leave every pod with a vague handoff error.
export function checkSetupSize(data) {
  const size = utf8Length(JSON.stringify({ data }));
  if (size <= MAX_SETUP_BYTES) return;
  throw new Error(`the setup data is ${size} bytes, over the ${MAX_SETUP_BYTES} byte limit for sharing it with the other pods`);
}

// One SharedArray per source keeps its items in memory once per pod; a VU copies only the ids, boxes and stats,
// and an item only when it reads it. Must run in the init context.
export function sharedSources(file, manifests) {
  const out = {};
  for (const [scenario, manifest] of Object.entries(manifests)) {
    out[scenario] = {};
    for (const name of Object.keys(manifest.sources ?? {})) {
      const key = `${scenario}/${name}`;
      const read = () => {
        const entry = JSON.parse(open(file))[key];
        if (!entry) throw new Error(`${file} has no source ${key}`);
        return entry;
      };
      out[scenario][name] = {
        items: new SharedArray(key, () => read().items),
        meta: new SharedArray(`${key}#meta`, () => {
          const { items, stats, boxes } = read();
          return [{ ids: items.map((i) => i.id), stats, boxes }];
        }),
      };
    }
  }
  return out;
}

export function pickedFor(items) {
  const out = {};
  for (const param of new Set(items.flatMap((i) => Object.keys(i.values ?? {})))) {
    if (items.every((i) => i.values?.[param]?.length)) out[param] = [...new Set(items.flatMap((i) => i.values[param]))];
  }
  return out;
}
