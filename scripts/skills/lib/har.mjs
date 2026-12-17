// Body values never leave this module; query values only when plain words under a non-secret name; ids in paths become {id}.
export const ID_SEGMENT = [/^\d+$/, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, /^[0-9a-f]{16,}$/i, /^[A-Za-z0-9+/_=-]{16,}$/, /^.{24,}$/];

export const SECRET_NAME = /token|key|secret|passw|pwd|sig|session|auth|credential|jwt|bearer|otp|private|cookie|code/i;
const MAX_VALUES = 5;

const STATIC_TYPES = new Set(['script', 'stylesheet', 'font', 'media', 'document', 'manifest', 'texttrack']);
const STATIC_FILE = /\.(m?js|css|map|html?|woff2?|ttf|otf)$/i;
const IMAGE_FILE = /\.(png|jpe?g|gif|svg|ico|webp|avif)$/i;
// Pages fetch chunks and tiles by XHR too, so the extension wins over the resource type; .json stays out since APIs serve it.
// Images count only without a base URL: under one they may be a tile server's API.
export const isStatic = (entry, url, base) =>
  STATIC_TYPES.has(entry._resourceType) ||
  STATIC_FILE.test(url.pathname) ||
  (!base && (entry._resourceType === 'image' || IMAGE_FILE.test(url.pathname)));

const isIdLike = (s) => ID_SEGMENT.slice(0, 4).some((re) => re.test(s));
const isPlainWord = (v) => /^[A-Za-z0-9._/-]{1,32}$/.test(v) && !isIdLike(v);

export function addQuery(query, searchParams) {
  for (const [name, value] of searchParams) {
    const entry = (query[name] ??= { values: new Set(), more: false });
    if (SECRET_NAME.test(name) || !isPlainWord(value) || entry.values.has(value)) continue;
    if (entry.values.size < MAX_VALUES) entry.values.add(value);
    else entry.more = true;
  }
}

export const queryOut = (query) => Object.fromEntries(Object.entries(query).map(([n, e]) => [n, [...e.values, ...(e.more ? ['…'] : [])]]));

const maskPath = (pathname) =>
  pathname
    .split('/')
    .map((seg) => (ID_SEGMENT.some((re) => re.test(seg)) ? '{id}' : seg))
    .join('/');

function shape(value) {
  if (Array.isArray(value)) return value.length === 0 ? [] : [shape(value[0])];
  if (value === null) return 'null';
  if (typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v)]));
  return typeof value;
}

export function body(postData) {
  if (!postData?.text) return undefined;
  try {
    return shape(JSON.parse(postData.text));
  } catch {
    return { contentType: postData.mimeType, length: postData.text.length };
  }
}

export function inBase(url, base) {
  if (!base) return true;
  if (url.origin !== base.origin) return false;
  const prefix = base.pathname.replace(/\/$/, '');
  return url.pathname === prefix || url.pathname.startsWith(`${prefix}/`);
}

/** One row per method and masked path from a HAR file, first body kept; headers, cookies and body values are never printed. */
export function harEndpoints(har, baseUrl) {
  const base = baseUrl ? new URL(baseUrl) : undefined;
  const rows = new Map();
  for (const entry of har.log?.entries ?? []) {
    const { request, response } = entry;
    const url = new URL(request.url);
    if (!inBase(url, base) || isStatic(entry, url, base)) continue;
    const path = maskPath(url.pathname);
    const key = `${request.method} ${path}`;
    let row = rows.get(key);
    if (row) row.count += 1;
    else rows.set(key, (row = { method: request.method, path, count: 1, query: {}, status: response?.status, body: body(request.postData) }));
    addQuery(row.query, url.searchParams);
  }
  return [...rows.values()].map((r) => ({ ...r, query: queryOut(r.query) }));
}
