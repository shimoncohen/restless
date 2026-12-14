import { specHash } from '../../lib/spec.mjs';

export const DEFAULT_BACKEND = 'http://localhost:8080';
export const DEFAULT_ENV = 'dev';

export function backendClient(baseUrl, fetchFn = fetch) {
  const root = baseUrl.replace(/\/$/, '');
  const request = async (method, path, body) => {
    let res;
    try {
      res = await fetchFn(`${root}${path}`, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw new Error(`${method} ${root}${path}: cannot reach the backend (${err.cause?.message ?? err.message})`);
    }
    const text = await res.text();
    let data;
    let isJson = true;
    try {
      data = text === '' ? null : JSON.parse(text);
    } catch {
      data = text;
      isJson = false;
    }
    if (!res.ok) throw new Error(`${method} ${root}${path}: ${res.status} ${data?.message ?? text}`);
    if (!isJson) throw new Error(`${method} ${root}${path}: expected JSON, got ${res.headers.get('content-type') ?? 'no content type'}`);
    return data;
  };
  return { get: (path) => request('GET', path), post: (path, body) => request('POST', path, body) };
}

const enc = encodeURIComponent;

export async function listApis(client, env, status) {
  const apis = await client.get(`/environments/${enc(env)}/apis`);
  return apis.filter((a) => status === undefined || a.status === status).map((a) => a.name);
}

export const getApi = (client, env, api) => client.get(`/environments/${enc(env)}/apis/${enc(api)}`);

export async function listRepos(client, { api, env } = {}) {
  const repos = await client.get('/repos');
  if (api === undefined) return repos;
  const held = new Set((await getApi(client, env, api)).scenarios.map((s) => s.name));
  return repos.map((r) => ({ ...r, holdsApi: r.scenarios.some((name) => held.has(name)) }));
}

/** The spec of one instance (the newest version without one); refuses one whose hash this repo would compute differently. */
export async function getSpec(client, env, api, instance) {
  const query = instance === undefined ? '' : `?instance=${enc(instance)}`;
  const body = await client.get(`/environments/${enc(env)}/apis/${enc(api)}/spec${query}`);
  const hash = specHash(body.spec);
  if (hash !== body.specHash) throw new Error(`${api}: the catalog's specHash ${body.specHash} is not the hash of the spec it returned (${hash})`);
  return body;
}

/** The base URL of the API's first current instance by name, the one a smoke run targets by default. */
export function defaultTarget(api) {
  return api.instances
    .filter((i) => i.current)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((i) => i.baseUrl)[0];
}
