import { describe, it, expect } from 'vitest';
import { harEndpoints } from '../scripts/skills/lib/har.mjs';

const entry = (method, url, extra = {}) => ({
  request: { method, url, headers: [{ name: 'Authorization', value: 'Bearer secret-token' }], cookies: [{ name: 'sid', value: 'x' }], ...extra },
  response: { status: 200 },
});

describe('harEndpoints', () => {
  const har = (...entries) => ({ log: { entries } });

  it('lists each method and path once, with query parameters, status and the body shape but no values', () => {
    const rows = harEndpoints(
      har(
        entry('GET', 'http://geo.test/wms?service=WMS&request=GetMap&token=abc'),
        entry('GET', 'http://geo.test/wms?service=WMS&format=png'),
        entry('POST', 'http://geo.test/login', { postData: { mimeType: 'application/json', text: '{"user":"u","pwd":"p","n":1,"ok":true,"x":null,"tags":["a"],"nested":{"access_key":"k"}}' } }),
        entry('POST', 'http://geo.test/upload', { postData: { mimeType: 'text/plain', text: 'raw-secret' } }),
        entry('POST', 'http://geo.test/scalar', { postData: { mimeType: 'application/json', text: '"abc-token"' } }),
        entry('GET', 'http://cdn.test/app.js'),
      ),
      'http://geo.test',
    );
    expect(rows).toEqual([
      { method: 'GET', path: '/wms', count: 2, query: { service: ['WMS'], request: ['GetMap'], token: [], format: ['png'] }, status: 200, body: undefined },
      {
        method: 'POST',
        path: '/login',
        count: 1,
        query: {},
        status: 200,
        body: { user: 'string', pwd: 'string', n: 'number', ok: 'boolean', x: 'null', tags: ['string'], nested: { access_key: 'string' } },
      },
      { method: 'POST', path: '/upload', count: 1, query: {}, status: 200, body: { contentType: 'text/plain', length: 10 } },
      { method: 'POST', path: '/scalar', count: 1, query: {}, status: 200, body: 'string' },
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/secret-token|sid|abc|"p"|"k"|raw-secret|abc-token/);
  });

  it('shows plain-word query values and only the names of everything else', () => {
    const hex40 = 'a'.repeat(40);
    const q = (query) => harEndpoints(har(entry('GET', `http://a.test/x?${query}`)))[0].query;
    expect(q('service=WMS&request=GetMap&format=image/png')).toEqual({ service: ['WMS'], request: ['GetMap'], format: ['image/png'] });
    expect(q('token=abc&apikey=WMS&sessionId=x&Auth_Code=y&pwd=z&jwt=a&Bearer=b&otp=1&private=p&cookie=c&credential=d&sig=s&key=k&secret=s')).toEqual(
      Object.fromEntries(['token', 'apikey', 'sessionId', 'Auth_Code', 'pwd', 'jwt', 'Bearer', 'otp', 'private', 'cookie', 'credential', 'sig', 'key', 'secret'].map((n) => [n, []])),
    );
    expect(q(`id=12345&u=123e4567-e89b-12d3-a456-426614174000&h=${hex40}&b=QUJDREVGR0hJSktMTU5PUA`)).toEqual({ id: [], u: [], h: [], b: [] });
    expect(q(`w=${'g'.repeat(15)}`)).toEqual({ w: ['g'.repeat(15)] });
    expect(q(`w=${'g'.repeat(32)}`)).toEqual({ w: [] });
    expect(q('w=' + 'g'.repeat(33))).toEqual({ w: [] });
  });

  it('lists several plain values of one parameter, deduplicated and capped at 5', () => {
    const rows = harEndpoints(
      har(...['a', 'b', 'a', 'c', 'd', 'e', 'f', 'g'].map((v) => entry('GET', `http://a.test/x?layer=${v}`)), entry('GET', 'http://a.test/x?layer=tok-123456789012345678')),
    );
    expect(rows[0].query).toEqual({ layer: ['a', 'b', 'c', 'd', 'e', '…'] });
  });

  it('replaces id-like path segments with {id} and merges the endpoints that become the same', () => {
    const uuid = '123e4567-e89b-12d3-a456-426614174000';
    const rows = harEndpoints(
      har(
        entry('GET', `http://a.test/pets/42/photos/${uuid}`),
        entry('GET', 'http://a.test/pets/7/photos/9f86d081884c7d659a2feaa0c55ad015'),
        entry('GET', 'http://a.test/pets/7/photos/' + 'x'.repeat(24)),
        entry('GET', 'http://a.test/pets/7/photos/QUJDREVGR0hJSktMTU5PUA=='),
        entry('GET', 'http://a.test/pets/list'),
      ),
    );
    expect(rows.map((r) => [r.path, r.count])).toEqual([
      ['/pets/{id}/photos/{id}', 4],
      ['/pets/list', 1],
    ]);
  });

  it('drops static files by resource type or extension, but keeps a JSON path', () => {
    const rows = harEndpoints(
      har(
        entry('GET', 'http://a.test/static/js/536.chunk.js'),
        { ...entry('GET', 'http://a.test/assets/logo'), _resourceType: 'image' },
        entry('GET', 'http://a.test/assets/tile.PNG'),
        entry('GET', 'http://a.test/Cesium/Assets/IAU2006_XYS_18.json'),
        entry('POST', 'http://a.test/graphql'),
      ),
    );
    expect(rows.map((r) => r.path)).toEqual(['/Cesium/Assets/IAU2006_XYS_18.json', '/graphql']);
  });

  it('keeps images under a base URL, since a tile server serves them as its API', () => {
    const rows = harEndpoints(
      har({ ...entry('GET', 'http://a.test/tiles/3/2/1.png'), _resourceType: 'image' }, entry('GET', 'http://a.test/tiles/viewer.js')),
      'http://a.test/tiles',
    );
    expect(rows.map((r) => r.path)).toEqual(['/tiles/{id}/{id}/1.png']);
  });

  it('matches the base URL by origin and path segment, not by string prefix', () => {
    const rows = harEndpoints(
      har(entry('GET', 'https://api.x.com/v1/a'), entry('GET', 'https://api.x.com.evil/v1/a'), entry('GET', 'https://api.x.com/v10/a'), entry('GET', 'https://api.x.com/v1')),
      'https://api.x.com/v1',
    );
    expect(rows.map((r) => r.path)).toEqual(['/v1/a', '/v1']);
  });
});
