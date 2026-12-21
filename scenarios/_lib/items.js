// No k6 imports (here or in values.js): the backend loads this file in Node to read and check a run's sources.
import { footprintBox } from './values.js';

export const MAX_ITEMS = 1000;

// Dotted names and array indexes (a.b[0].c); an empty path is the value itself and a path that finds nothing is undefined.
export function pathGet(value, path) {
  let v = value;
  for (const key of path.split(/[.[\]]+/).filter(Boolean)) {
    if (v === null || typeof v !== 'object') return undefined;
    v = v[key];
  }
  return v;
}

const validId = (id) => typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));

export function itemsFrom(answer, source) {
  const found = pathGet(answer, source.items);
  const keys = source.items.split(/[.[\]]+/).filter(Boolean);
  const parent = pathGet(answer, keys.slice(0, -1).join('.'));
  // JSON converted from XML, as some catalogs answer, gives one record as an object, several as a list, and none as
  // a missing key; a missing parent still means a wrong path.
  const none = found == null && keys.length > 0 && parent !== null && typeof parent === 'object';
  const list = none ? [] : found !== null && typeof found === 'object' && !Array.isArray(found) ? [found] : found;
  if (!Array.isArray(list)) throw new Error(`items path "${source.items}" is not a list`);
  const seen = new Set();
  const items = [];
  let skipped = 0;
  for (const raw of list) {
    const id = pathGet(raw, source.id);
    if (!validId(id) || seen.has(String(id))) {
      skipped += 1;
      continue;
    }
    seen.add(String(id));
    const label = source.label === undefined ? undefined : pathGet(raw, source.label);
    const fields = {};
    for (const [name, path] of Object.entries(source.fields ?? {})) {
      const v = pathGet(raw, path);
      if (v !== undefined) fields[name] = v;
    }
    items.push({ id, label: label === undefined || label === null ? String(id) : label, fields });
    if (items.length === MAX_ITEMS) break;
  }
  return { items, skipped };
}

export function referencedFields(manifest) {
  const refs = {};
  for (const p of Object.values(manifest.params ?? {})) {
    for (const [key, footprint] of [['within', true], ['from', false]]) {
      if (!p[key]) continue;
      const [param, field] = p[key].split('.');
      const src = manifest.params[param]?.source;
      if (src) (refs[src] ??= {})[field] = footprint || refs[src]?.[field] === true;
    }
  }
  return refs;
}

// Keeps only the referenced fields, so the run's sources stay small, and drops items that lack one or hold a bad footprint.
// boxes[name][field] holds the box of each kept item's footprint, in item order, so a sampler can skip an item without reading it.
export function prepareSources(manifest, loaded) {
  const refs = referencedFields(manifest);
  const sources = {};
  const stats = {};
  const droppedIds = {};
  const boxes = {};
  for (const [name, { items, skipped }] of Object.entries(loaded)) {
    const fields = Object.entries(refs[name] ?? {});
    const kept = [];
    const keptBoxes = Object.fromEntries(fields.filter(([, footprint]) => footprint).map(([f]) => [f, []]));
    droppedIds[name] = [];
    for (const item of items) {
      const itemBoxes = Object.fromEntries(Object.keys(keptBoxes).map((f) => [f, item.fields[f] === undefined ? undefined : footprintBox(item.fields[f])]));
      const ok = fields.every(([f, footprint]) => item.fields[f] !== undefined && (!footprint || itemBoxes[f] !== undefined));
      if (ok) {
        kept.push({ ...item, fields: Object.fromEntries(fields.map(([f]) => [f, item.fields[f]])) });
        for (const f of Object.keys(keptBoxes)) keptBoxes[f].push(itemBoxes[f]);
      } else droppedIds[name].push(String(item.id));
    }
    if (kept.length === 0) throw new Error(`source "${name}": none of its ${items.length} items has ${fields.map(([f]) => f).join(', ')} as a usable value`);
    sources[name] = kept;
    boxes[name] = keptBoxes;
    stats[name] = { items: kept.length, dropped: skipped + droppedIds[name].length };
  }
  return { sources, stats, droppedIds, boxes };
}

export function checkValues(manifest, sources, values, droppedIds = {}) {
  for (const [param, ids] of Object.entries(values ?? {})) {
    const name = manifest.params?.[param]?.source;
    if (!name || !sources[name]) throw new Error(`param "${param}": not a source param of this scenario`);
    const listed = new Set(sources[name].map((i) => String(i.id)));
    const dropped = new Set(droppedIds[name] ?? []);
    const unusable = ids.map(String).filter((id) => dropped.has(id));
    if (unusable.length > 0) throw new Error(`param "${param}": the source "${name}" lists ${unusable.join(', ')} but without a usable value for ${Object.keys(referencedFields(manifest)[name] ?? {}).join(', ')}`);
    const gone = ids.map(String).filter((id) => !listed.has(id));
    if (gone.length > 0) throw new Error(`param "${param}": the source "${name}" no longer lists ${gone.join(', ')}`);
  }
}
