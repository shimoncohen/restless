import { createHash } from 'node:crypto';
import { parse } from 'yaml';

interface EndpointRow {
  method: string;
  path: string;
  operationId: string | null;
  isWrite: boolean;
}

type ParsedSpec = { spec: Record<string, unknown> } | { reason: string };

// Real specs nest a few dozen levels; the recursive walks below overflow the stack in the thousands.
const MAX_DEPTH = 256;
const TOO_DEEP = 'the spec is nested too deeply';

const METHODS = ['get', 'head', 'post', 'put', 'patch', 'delete'] as const;
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const nestedTooDeeply = (root: unknown): boolean => {
  const stack: [unknown, number][] = [[root, 1]];
  for (let frame = stack.pop(); frame; frame = stack.pop()) {
    const [value, depth] = frame;
    if (typeof value !== 'object' || value === null) continue;
    if (depth > MAX_DEPTH) return true;
    for (const child of Object.values(value)) stack.push([child, depth + 1]);
  }
  return false;
};

// Postgres JSONB cannot store U+0000 in a string or key, so the store step would fail.
const hasNul = (value: unknown): boolean => {
  if (typeof value === 'string') return value.includes('\u0000');
  if (Array.isArray(value)) return value.some(hasNul);
  return isObject(value) && Object.entries(value).some(([key, item]) => hasNul(key) || hasNul(item));
};

/** Accepts JSON or YAML, OpenAPI 3 or Swagger 2. */
function parseSpec(text: string): ParsedSpec {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    try {
      // yaml's duplicate-key check is quadratic in the number of keys (minutes for a 1 MB spec); the last duplicate wins, as in JSON.
      doc = parse(text, { uniqueKeys: false });
    } catch (err) {
      // yaml reports a stack overflow as a parse error carrying the engine's message.
      if (err instanceof RangeError || (err as Error).message.includes('call stack')) return { reason: TOO_DEEP };
      return { reason: `not JSON or YAML: ${(err as Error).message.split('\n')[0] ?? ''}` };
    }
  }
  if (!isObject(doc)) return { reason: 'not an OpenAPI document' };
  if (typeof doc.openapi !== 'string' && typeof doc.swagger !== 'string') return { reason: 'no "openapi" or "swagger" version field' };
  if (!isObject(doc.paths)) return { reason: 'no "paths" object' };
  if (nestedTooDeeply(doc)) return { reason: TOO_DEEP };
  if (hasNul(doc)) return { reason: 'a NUL character (\\u0000) cannot be stored' };
  return { spec: doc };
}

// Keys sorted at every level, so the hash does not change with key order or formatting (YAML upload vs JSON scan, JSONB storage).
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isObject(value))
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  return JSON.stringify(value);
};

const specHash = (spec: Record<string, unknown>): string => `sha256:${createHash('sha256').update(canonical(spec)).digest('hex')}`;

function endpointsOf(spec: Record<string, unknown>): EndpointRow[] {
  const paths = isObject(spec.paths) ? spec.paths : {};
  return Object.entries(paths).flatMap(([path, item]) =>
    isObject(item)
      ? METHODS.filter((m) => isObject(item[m])).map((m) => {
          const method = m.toUpperCase();
          const operationId = (item[m] as Record<string, unknown>).operationId;
          return { method, path, operationId: typeof operationId === 'string' ? operationId : null, isWrite: WRITE_METHODS.has(method) };
        })
      : []
  );
}

export { parseSpec, specHash, endpointsOf };
export type { EndpointRow };
