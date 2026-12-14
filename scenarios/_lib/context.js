import { check } from 'k6';
import http from 'k6/http';

const RUN_HEADER = 'X-Restless-Run-Id';
const DEFAULT_TOKEN_ENV = 'RESTLESS_AUTH_TOKEN';

export function withQuery(url, query) {
  const keys = Object.keys(query);
  if (keys.length === 0) return url;
  const qs = keys.map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(query[k])}`).join('&');
  return url + (/[?&]$/.test(url) ? '' : url.includes('?') ? '&' : '?') + qs;
}

export function makeContext(run, scenarioName, manifest, live, as = {}) {
  const baseUrl = run.targets[scenarioName].replace(/\/$/, '');
  const headers = { [RUN_HEADER]: run.runId };
  const query = {};
  const auth = manifest.auth;
  if (auth) {
    const envName = auth.tokenEnv ?? DEFAULT_TOKEN_ENV;
    const token = __ENV[envName];
    if (!token) throw new Error(`${scenarioName}: auth needs the ${envName} environment variable`);
    if (auth.in === 'header') headers[auth.name] = token;
    else if (auth.in === 'query') query[auth.name] = token;
    else throw new Error(`${scenarioName}: auth.in must be "header" or "query", got "${auth.in}"`);
  }
  // shortcut: writes are gated per scenario, not per endpoint; match paths against writeEnabled if a scenario mixes allowed and forbidden writes.
  const writesAllowed = (manifest.writeEnabled ?? []).length > 0;

  const url = (path) => withQuery(baseUrl + path, query);
  const expected = as.statuses ?? [];
  const params = (extra = {}, path = '') => ({
    ...(expected.length > 0 ? { responseCallback: http.expectedStatuses({ min: 200, max: 399 }, ...expected) } : {}),
    ...(as.timeout === undefined ? {} : { timeout: as.timeout }),
    ...extra,
    headers: { ...headers, ...(extra.headers ?? {}) },
    tags: { restless_run: run.runId, name: path.split('?')[0], ...(as.kind ? { restless_kind: as.kind } : {}), ...(extra.tags ?? {}) },
  });

  // k6 errors embed the full URL, so the auth query value is cut from every string before it is printed.
  const secrets = Object.values(query).flatMap((v) => [v, encodeURIComponent(v)]).filter(Boolean);
  const redact = (v) => (typeof v === 'string' ? secrets.reduce((text, secret) => text.split(secret).join('***'), v) : v);
  // `path` is what the scenario passed, before the auth query is added.
  const seen = (res, method, path, body) => {
    live?.response(res, expected);
    const item = live?.item?.();
    if (item !== undefined) {
      const line = { t: new Date().toISOString(), item, kind: as.kind ?? null, method, path, body: typeof body === 'string' ? body : null, status: res.status, ms: Math.round(res.timings.duration * 100) / 100 };
      if (res.error) line.error = res.error;
      console.log(`RESTLESS_REQ ${JSON.stringify(Object.fromEntries(Object.entries(line).map(([k, v]) => [k, redact(v)])))}`);
    }
    return res;
  };

  return {
    runId: run.runId,
    baseUrl,
    as: (kind, statuses = [], { timeout } = {}) => makeContext(run, scenarioName, manifest, live, { kind, statuses, timeout }),
    get: (path, p) => seen(http.get(url(path), params(p, path)), 'GET', path),
    head: (path, p) => seen(http.head(url(path), params(p, path)), 'HEAD', path),
    check: (val, sets) => (live ? live.check(val, sets) : check(val, sets)),
    send(method, path, body, p) {
      if (!writesAllowed) throw new Error(`${scenarioName}: ${method} ${path} needs writeEnabled in manifest.yaml`);
      return seen(http.request(method, url(path), body, params(p, path)), method, path, body);
    },
  };
}
