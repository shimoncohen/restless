import { ID_SEGMENT, SECRET_NAME, addQuery, body, inBase, queryOut } from './har.mjs';

const STATIC_TYPES = new Set(['script', 'stylesheet', 'image', 'font', 'media', 'document', 'manifest', 'texttrack']);
const STATIC_FILE = /\.(m?js|css|map|html?|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|otf)$/i;
// Shorter values (page=1, size=10, kind=map) match a response by chance far more often than by reuse.
const MIN_REUSED_LENGTH = 4;

const isStatic = (entry, url) =>
  STATIC_TYPES.has(entry._resourceType) || (!entry._resourceType && STATIC_FILE.test(url.pathname));

function childPath(at, key) {
  if (typeof key === 'number') return `${at}[${key}]`;
  return /^[A-Za-z_$][\w$]*$/.test(key) ? `${at}.${key}` : `${at}[${JSON.stringify(key)}]`;
}

function* leaves(value, at = '$') {
  if (Array.isArray(value)) for (const [i, v] of value.entries()) yield* leaves(v, childPath(at, i));
  else if (value !== null && typeof value === 'object')
    for (const [k, v] of Object.entries(value)) yield* leaves(v, childPath(at, k));
  else if (typeof value === 'string' || typeof value === 'number') yield [String(value), at];
}

function parseJson(content) {
  if (!content?.text || content.encoding || !/json/i.test(content.mimeType ?? '')) return undefined;
  try {
    return JSON.parse(content.text);
  } catch {
    return undefined;
  }
}

function findReuse(request, url, produced) {
  const reuse = [];
  const link = (where, at, value, minLength = MIN_REUSED_LENGTH) => {
    const from = value.length >= minLength ? produced.get(value) : undefined;
    if (from) reuse.push({ in: where, at, from });
    return Boolean(from);
  };
  const segments = url.pathname.split('/').map((seg, i) => {
    const idLike = ID_SEGMENT.some((re) => re.test(seg));
    const reused = link('path', i, decodeURIComponent(seg), idLike ? 1 : MIN_REUSED_LENGTH);
    return reused || idLike ? '{id}' : seg;
  });
  for (const [name, value] of url.searchParams) link('query', name, value);
  for (const { name, value } of request.headers ?? []) {
    if (!/^cookie$/i.test(name)) link('header', name, value.replace(/^Bearer\s+/i, ''));
  }
  const sent = parseJson(request.postData);
  if (sent !== undefined) for (const [value, at] of leaves(sent)) link('body', at, value);
  return { path: segments.join('/'), reuse };
}

function addAuthNames(auth, request, url) {
  for (const { name } of request.headers ?? []) if (SECRET_NAME.test(name)) auth.headers.add(name);
  for (const name of url.searchParams.keys()) if (SECRET_NAME.test(name)) auth.query.add(name);
}

/** Values, headers and cookies never leave this function: a reuse link names only where a value came from. */
export function harFlow(har, baseUrl) {
  const base = baseUrl ? new URL(baseUrl) : undefined;
  const startedAt = (entry) => Date.parse(entry.startedDateTime);
  const entries = [...(har.log?.entries ?? [])].sort((a, b) => startedAt(a) - startedAt(b));
  const produced = new Map();
  const auth = { headers: new Set(), query: new Set() };
  const dropped = { static: 0, otherHosts: 0 };
  const steps = [];
  for (const entry of entries) {
    const { request, response } = entry;
    const url = new URL(request.url);
    if (!inBase(url, base)) dropped.otherHosts += 1;
    else if (isStatic(entry, url)) dropped.static += 1;
    else {
      const step = steps.length + 1;
      const { path, reuse } = findReuse(request, url, produced);
      const query = {};
      const linked = new Set(reuse.filter((r) => r.in === 'query').map((r) => r.at));
      addQuery(
        query,
        [...url.searchParams].map(([name, value]) => [name, linked.has(name) ? '' : value]),
      );
      addAuthNames(auth, request, url);
      const { method, postData } = request;
      steps.push({ step, method, path, query: queryOut(query), status: response?.status, body: body(postData), reuse });
      const fromThisStep = new Map();
      const answer = parseJson(response?.content);
      for (const [value, at] of answer === undefined ? [] : leaves(answer)) {
        if (!fromThisStep.has(value)) fromThisStep.set(value, { step, at });
      }
      for (const [value, from] of fromThisStep) produced.set(value, from);
    }
  }
  return { steps, auth: { headers: [...auth.headers], query: [...auth.query] }, dropped };
}
