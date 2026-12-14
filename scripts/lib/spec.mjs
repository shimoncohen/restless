import { createHash } from 'node:crypto';

const METHODS = ['get', 'head', 'post', 'put', 'patch', 'delete'];
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

// Same as the backend's catalog/models/openapiSpec.ts, so a snapshot's hash equals the specHash the catalog API returned.
export const canonical = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
};

export const specHash = (spec) => `sha256:${createHash('sha256').update(canonical(spec)).digest('hex')}`;

export const endpointKey = (e) => `${e.method} ${e.path}`;

export function endpointsOf(spec) {
  const paths = isObject(spec.paths) ? spec.paths : {};
  return Object.entries(paths).flatMap(([path, item]) =>
    isObject(item)
      ? METHODS.filter((m) => isObject(item[m])).map((m) => {
          const method = m.toUpperCase();
          const { operationId } = item[m];
          return { method, path, operationId: typeof operationId === 'string' ? operationId : null, isWrite: WRITE_METHODS.has(method) };
        })
      : [],
  );
}

const pointer = (root, ref) =>
  ref
    .slice(2)
    .split('/')
    .map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'))
    .reduce((node, part) => (isObject(node) || Array.isArray(node) ? node[part] : undefined), root);

// A $ref that points back into itself is left as the $ref, so recursive schemas compare by name.
// A target resolved without cutting a cycle does not depend on the path that reached it, so it is shared: a chain of schemas
// that each refer to two others would otherwise be inlined exponentially often.
function resolve(node, root, ctx, seen = []) {
  if (Array.isArray(node)) return node.map((item) => resolve(item, root, ctx, seen));
  if (!isObject(node)) return node;
  if (typeof node.$ref === 'string' && node.$ref.startsWith('#/')) {
    if (seen.includes(node.$ref)) {
      ctx.cuts += 1;
      return { $ref: node.$ref };
    }
    if (ctx.memo.has(node.$ref)) return ctx.memo.get(node.$ref);
    const target = pointer(root, node.$ref);
    if (target === undefined) return { $ref: node.$ref };
    const cutsBefore = ctx.cuts;
    const resolved = resolve(target, root, ctx, [...seen, node.$ref]);
    if (ctx.cuts === cutsBefore) ctx.memo.set(node.$ref, resolved);
    return resolved;
  }
  return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, resolve(value, root, ctx, seen)]));
}

// Digest per object, remembered, because the resolved tree shares subtrees and its canonical string would be exponentially long.
function fingerprint(value, cache) {
  if (!isObject(value) && !Array.isArray(value)) return JSON.stringify(value);
  if (cache.has(value)) return cache.get(value);
  const parts = Array.isArray(value)
    ? value.map((item) => fingerprint(item, cache))
    : Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${fingerprint(value[key], cache)}`);
  const digest = createHash('sha256').update(`${Array.isArray(value) ? '[' : '{'}${parts.join(',')}`).digest('hex');
  cache.set(value, digest);
  return digest;
}

function operations(spec) {
  const out = new Map();
  const ctx = { memo: new Map(), cuts: 0 };
  for (const e of endpointsOf(spec)) {
    const item = spec.paths[e.path];
    out.set(endpointKey(e), { endpoint: e, operation: resolve({ ...item[e.method.toLowerCase()], pathParameters: item.parameters ?? [] }, spec, ctx) });
  }
  return out;
}

export function diffSpecs(oldSpec, newSpec) {
  const before = operations(oldSpec);
  const after = operations(newSpec);
  const cache = new WeakMap();
  const added = [...after.keys()].filter((k) => !before.has(k)).map((k) => after.get(k).endpoint);
  const removed = [...before.keys()].filter((k) => !after.has(k)).map((k) => before.get(k).endpoint);
  const changed = [...after.keys()]
    .filter((k) => before.has(k))
    .map((k) => {
      const a = before.get(k).operation;
      const b = after.get(k).operation;
      const fields = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((f) => fingerprint(a[f], cache) !== fingerprint(b[f], cache)).sort();
      return { ...after.get(k).endpoint, fields };
    })
    .filter((c) => c.fields.length > 0);
  return { added, removed, changed };
}

/** Keeps the removed and changed endpoints a scenario covers; added endpoints are new to every scenario. */
export function forScenario(diff, manifest) {
  const covered = new Set(manifest.endpoints.map(endpointKey));
  return { added: diff.added, removed: diff.removed.filter((e) => covered.has(endpointKey(e))), changed: diff.changed.filter((e) => covered.has(endpointKey(e))) };
}

export function changeList({ added, removed, changed }) {
  const rows = [
    ...added.map((e) => [endpointKey(e), 'added']),
    ...changed.map((e) => [endpointKey(e), `changed: ${e.fields.join(', ')}`]),
    ...removed.map((e) => [endpointKey(e), 'removed']),
  ];
  if (rows.length === 0) return 'No endpoint changes.\n';
  return ['| Endpoint | Change |', '|---|---|', ...rows.map(([k, c]) => `| \`${k}\` | ${c} |`), ''].join('\n');
}
