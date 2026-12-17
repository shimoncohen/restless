import { describe, it, expect } from 'vitest';
import { harFlow } from '../scripts/skills/lib/har-flow.mjs';

const json = (value) => ({ mimeType: 'application/json', text: JSON.stringify(value) });
const entry = (at, method, url, { headers = [], postData, status = 200, content, resourceType = 'fetch' } = {}) => ({
  startedDateTime: new Date(Date.UTC(2026, 0, 1, 0, 0, at)).toISOString(),
  _resourceType: resourceType,
  request: { method, url, headers, cookies: [{ name: 'sid', value: 'cookie-value' }], postData },
  response: { status, content: content ?? { mimeType: 'text/plain', text: '' } },
});
const har = (...entries) => ({ log: { entries } });
const ORDER_ID = 'ord-7f3a9';
const TOKEN = 'tok-abcdef123456';

describe('harFlow', () => {
  it('keeps the recorded calls in start-time order, one step each', () => {
    const flow = harFlow(
      har(
        entry(2, 'GET', 'http://shop.test/orders/12'),
        entry(0, 'POST', 'http://shop.test/orders', { postData: json({ customer: 'c', items: [1] }), status: 201 }),
        entry(1, 'GET', 'http://shop.test/orders?state=open'),
      ),
    );
    expect(flow.steps).toEqual([
      {
        step: 1,
        method: 'POST',
        path: '/orders',
        query: {},
        status: 201,
        body: { customer: 'string', items: ['number'] },
        reuse: [],
      },
      { step: 2, method: 'GET', path: '/orders', query: { state: ['open'] }, status: 200, body: undefined, reuse: [] },
      { step: 3, method: 'GET', path: '/orders/{id}', query: {}, status: 200, body: undefined, reuse: [] },
    ]);
  });

  it('links a value a later call sends to the response it came from, without printing the value', () => {
    const flow = harFlow(
      har(
        entry(0, 'POST', 'http://shop.test/login', { content: json({ auth: { token: TOKEN } }) }),
        entry(1, 'POST', 'http://shop.test/orders', { content: json({ data: [{ id: ORDER_ID, n: 42 }] }) }),
        entry(2, 'GET', `http://shop.test/orders/${ORDER_ID}?ref=${ORDER_ID}`, {
          headers: [{ name: 'Authorization', value: `Bearer ${TOKEN}` }],
        }),
        entry(3, 'POST', 'http://shop.test/orders/42/pay', { postData: json({ order: { ref: ORDER_ID } }) }),
      ),
    );
    expect(flow.steps[2].path).toBe('/orders/{id}');
    expect(flow.steps[2].reuse).toEqual([
      { in: 'path', at: 2, from: { step: 2, at: '$.data[0].id' } },
      { in: 'query', at: 'ref', from: { step: 2, at: '$.data[0].id' } },
      { in: 'header', at: 'Authorization', from: { step: 1, at: '$.auth.token' } },
    ]);
    expect(flow.steps[3].reuse).toEqual([
      { in: 'path', at: 2, from: { step: 2, at: '$.data[0].n' } },
      { in: 'body', at: '$.order.ref', from: { step: 2, at: '$.data[0].id' } },
    ]);
    expect(JSON.stringify(flow)).not.toMatch(new RegExp(`${ORDER_ID}|${TOKEN}|cookie-value`));
  });

  it('links to the latest earlier response that held the value', () => {
    const flow = harFlow(
      har(
        entry(0, 'GET', 'http://a.test/a', { content: json({ id: ORDER_ID }) }),
        entry(1, 'GET', 'http://a.test/b', { content: json({ other: ORDER_ID }) }),
        entry(2, 'GET', `http://a.test/c/${ORDER_ID}`),
      ),
    );
    expect(flow.steps[2].reuse).toEqual([{ in: 'path', at: 2, from: { step: 2, at: '$.other' } }]);
  });

  it('ignores short or common values that would link by chance', () => {
    const flow = harFlow(
      har(
        entry(0, 'GET', 'http://a.test/a', { content: json({ page: 1, ok: true, kind: 'map', size: 10 }) }),
        entry(1, 'GET', 'http://a.test/b?page=1&ok=true&kind=map&size=10', { postData: json({ size: 10 }) }),
      ),
    );
    expect(flow.steps[1].reuse).toEqual([]);
  });

  it('masks a reused path segment as {id} even when it does not look like an id', () => {
    const flow = harFlow(
      har(
        entry(0, 'GET', 'http://a.test/layers', { content: json([{ name: 'orthophoto' }]) }),
        entry(1, 'GET', 'http://a.test/layers/orthophoto'),
      ),
    );
    expect(flow.steps[1]).toMatchObject({
      path: '/layers/{id}',
      reuse: [{ in: 'path', at: 2, from: { step: 1, at: '$[0].name' } }],
    });
  });

  it('names the headers and query parameters that look like auth, not their values', () => {
    const flow = harFlow(
      har(
        entry(0, 'GET', 'http://a.test/a?api_key=k1&layer=x', {
          headers: [
            { name: 'x-api-key', value: 'k2' },
            { name: 'Accept', value: 'json' },
          ],
        }),
        entry(1, 'GET', 'http://a.test/b', {
          headers: [
            { name: 'Authorization', value: 'Bearer t' },
            { name: 'Cookie', value: 'sid=1' },
          ],
        }),
      ),
    );
    expect(flow.auth).toEqual({ headers: ['x-api-key', 'Authorization', 'Cookie'], query: ['api_key'] });
  });

  it('drops static files and calls outside the base URL, and counts them', () => {
    const flow = harFlow(
      har(
        entry(0, 'GET', 'http://a.test/api/x'),
        entry(1, 'GET', 'http://a.test/api/app.js', { resourceType: 'script' }),
        entry(2, 'GET', 'http://a.test/api/site.css', { resourceType: null }),
        entry(3, 'GET', 'http://a.test/api/', { resourceType: 'document' }),
        entry(4, 'GET', 'http://cdn.test/api/y'),
      ),
      'http://a.test/api',
    );
    expect(flow.steps.map((s) => s.path)).toEqual(['/api/x']);
    expect(flow.dropped).toEqual({ static: 3, otherHosts: 1 });
  });

  it('drops a static file the page fetched by XHR or fetch, but keeps a JSON path', () => {
    const flow = harFlow(
      har(
        entry(0, 'GET', 'http://a.test/static/js/536.chunk.js', { resourceType: 'fetch' }),
        entry(1, 'GET', 'http://a.test/assets/img/tile.PNG', { resourceType: 'xhr' }),
        entry(2, 'GET', 'http://a.test/Cesium/Assets/IAU2006_XYS_18.json', { resourceType: 'xhr' }),
        entry(3, 'POST', 'http://a.test/graphql', { postData: json({ query: 'q' }) }),
      ),
    );
    expect(flow.steps.map((s) => s.path)).toEqual(['/Cesium/Assets/IAU2006_XYS_18.json', '/graphql']);
    expect(flow.dropped).toEqual({ static: 2, otherHosts: 0 });
  });

  it('keeps images under a base URL, since a tile server serves them as its API', () => {
    const flow = harFlow(
      har(
        entry(0, 'GET', 'http://a.test/tiles/3/2/1.png', { resourceType: 'image' }),
        entry(1, 'GET', 'http://a.test/tiles/3/2/2.png', { resourceType: 'xhr' }),
        entry(2, 'GET', 'http://a.test/tiles/viewer.js', { resourceType: 'fetch' }),
      ),
      'http://a.test/tiles',
    );
    expect(flow.steps.map((s) => s.path)).toEqual(['/tiles/{id}/{id}/1.png', '/tiles/{id}/{id}/2.png']);
    expect(flow.dropped).toEqual({ static: 1, otherHosts: 0 });
  });

  it('skips response bodies that are not JSON', () => {
    const flow = harFlow(
      har(
        entry(0, 'GET', 'http://a.test/a', {
          content: { mimeType: 'application/json', encoding: 'base64', text: 'eyJpZCI6Im9yZC03ZjNhOSJ9' },
        }),
        entry(1, 'GET', 'http://a.test/b', { content: { mimeType: 'application/json', text: '{not json' } }),
        entry(2, 'GET', `http://a.test/c/${ORDER_ID}`),
      ),
    );
    expect(flow.steps[2].reuse).toEqual([]);
  });
});
