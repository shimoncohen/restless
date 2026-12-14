import { backendClient } from '../../scripts/skills/lib/backend.mjs';

// Answers by "METHOD path"; anything else is a 404 like the backend's.
export function fakeBackend(routes) {
  const calls = [];
  const fetchFn = async (url, init) => {
    const { pathname, search } = new URL(url);
    const key = `${init.method} ${pathname}${search}`;
    calls.push({ key, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    const route = routes[key];
    const [status, body] = typeof route === 'function' ? route() : route ?? [404, { message: 'Not Found' }];
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  };
  return { client: backendClient('http://restless.test/', fetchFn), calls };
}
