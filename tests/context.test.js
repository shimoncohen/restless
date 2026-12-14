import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { calls } from './stubs/k6-http.js';
import { makeContext } from '../scenarios/_lib/context.js';

const run = { runId: 'r1', targets: { s: 'http://s/' } };
const make = (manifest = {}) => makeContext(run, 's', manifest);

beforeEach(() => {
  calls.length = 0;
  globalThis.__ENV = { RESTLESS_AUTH_TOKEN: 'tok' };
});

describe('makeContext', () => {
  it('sends the run id header and restless_run tag, and names requests by path without the query', () => {
    make().get('/a?x=1');
    const [url, params] = calls[0].args;
    expect(url).toBe('http://s/a?x=1');
    expect(params.headers['X-Restless-Run-Id']).toBe('r1');
    expect(params.tags).toEqual({ restless_run: 'r1', name: '/a' });
  });

  it('lets a caller tags.name win', () => {
    make().get('/a', { tags: { name: 'custom' } });
    expect(calls[0].args[1].tags.name).toBe('custom');
  });

  it('puts header auth in the header and not the query', () => {
    make({ auth: { in: 'header', name: 'X-Key' } }).get('/a');
    const [url, params] = calls[0].args;
    expect(params.headers['X-Key']).toBe('tok');
    expect(url).toBe('http://s/a');
  });

  it('appends query auth with ? or & and keeps the token out of the name tag', () => {
    const ctx = make({ auth: { in: 'query', name: 'apikey' } });
    ctx.get('/a');
    ctx.get('/a?x=1');
    expect(calls[0].args[0]).toBe('http://s/a?apikey=tok');
    expect(calls[1].args[0]).toBe('http://s/a?x=1&apikey=tok');
    expect(calls[1].args[1].tags.name).toBe('/a');
    expect(calls[0].args[1].headers.apikey).toBeUndefined();
  });

  it('reads the token from auth.tokenEnv', () => {
    globalThis.__ENV = { MY_TOKEN: 'abc' };
    make({ auth: { in: 'query', name: 'k', tokenEnv: 'MY_TOKEN' } }).get('/a');
    expect(calls[0].args[0]).toBe('http://s/a?k=abc');
  });

  it('throws when the token env var is empty', () => {
    globalThis.__ENV = {};
    expect(() => make({ auth: { in: 'header', name: 'X' } })).toThrow('s: auth needs the RESTLESS_AUTH_TOKEN environment variable');
    globalThis.__ENV = {};
    expect(() => make({ auth: { in: 'header', name: 'X', tokenEnv: 'MY_TOKEN' } })).toThrow('s: auth needs the MY_TOKEN environment variable');
  });

  it('rejects an unknown auth.in', () => {
    expect(() => make({ auth: { in: 'cookie', name: 'X' } })).toThrow('auth.in must be "header" or "query"');
  });

  it('refuses send without writeEnabled and calls http.request with it', () => {
    expect(() => make().send('POST', '/a', '{}')).toThrow('needs writeEnabled');
    make({ writeEnabled: ['POST /a'] }).send('POST', '/a', '{}');
    expect(calls[0].method).toBe('POST');
    expect(calls[0].args.slice(0, 2)).toEqual(['http://s/a', '{}']);
  });
});

describe('makeContext as(kind, statuses)', () => {
  it('tags requests with restless_kind and keeps the other tags', () => {
    make().as('miss').get('/a');
    expect(calls[0].args[1].tags).toEqual({ restless_run: 'r1', name: '/a', restless_kind: 'miss' });
  });

  it('marks 2xx, 3xx and the given statuses as expected, so k6 does not count them as failed', () => {
    make().as('miss', [404]).get('/a');
    expect(calls[0].args[1].responseCallback).toEqual({ expectedStatuses: [{ min: 200, max: 399 }, 404] });
  });

  it('leaves the callback out without extra statuses', () => {
    make().as('valid').get('/a');
    expect(calls[0].args[1].responseCallback).toBeUndefined();
  });

  it('sets the request timeout when given, and lets a request params override it', () => {
    make().as('explore', [], { timeout: 10000 }).get('/a');
    make().as('explore', [], { timeout: 10000 }).get('/a', { timeout: 5000 });
    make().as('valid').get('/a');
    expect(calls[0].args[1].timeout).toBe(10000);
    expect(calls[1].args[1].timeout).toBe(5000);
    expect(calls[2].args[1]).not.toHaveProperty('timeout');
  });

  it('does not change the original context', () => {
    const ctx = make();
    ctx.as('miss', [404]);
    ctx.get('/a');
    expect(calls[0].args[1].tags.restless_kind).toBeUndefined();
  });

  it('reports the extra statuses to the live numbers as not failed', () => {
    const seen = [];
    const live = { response: (res, expected) => seen.push([res.status, expected]) };
    makeContext(run, 's', {}, live).as('miss', [404]).get('/a');
    expect(seen).toEqual([[200, [404]]]);
  });
});

describe('makeContext request lines', () => {
  let out;
  const live = (item) => ({ response() {}, item: () => item });
  beforeEach(() => {
    out = [];
    vi.spyOn(console, 'log').mockImplementation((m) => out.push(m));
  });
  afterEach(() => vi.restoreAllMocks());
  const lines = () => out.filter((m) => m.startsWith('RESTLESS_REQ ')).map((m) => JSON.parse(m.slice('RESTLESS_REQ '.length)));

  it('records the item, kind, method, path, body, status and time of a request in a load iteration', () => {
    make({ writeEnabled: ['POST /a'] });
    makeContext(run, 's', { writeEnabled: ['POST /a'] }, live('item0')).as('valid').send('POST', '/a?x=1', '{"k":1}');
    const [line] = lines();
    expect(Object.keys(line)).toEqual(['t', 'item', 'kind', 'method', 'path', 'body', 'status', 'ms']);
    expect(line).toMatchObject({ item: 'item0', kind: 'valid', method: 'POST', path: '/a?x=1', body: '{"k":1}', status: 200, ms: 12.5 });
    expect(new Date(line.t).toISOString()).toBe(line.t);
  });

  it('has a null kind without as(), and a null body for a get or a body that is not a string', () => {
    const ctx = makeContext(run, 's', { writeEnabled: ['PUT /a'] }, live('item1'));
    ctx.get('/a');
    ctx.send('PUT', '/a', { not: 'string' });
    expect(lines().map((l) => [l.kind, l.body, l.method])).toEqual([[null, null, 'GET'], [null, null, 'PUT']]);
  });

  it('records a head request', () => {
    makeContext(run, 's', {}, live('item0')).head('/a');
    expect(lines()[0].method).toBe('HEAD');
  });

  it('keeps the auth token out of the path and the line', () => {
    makeContext(run, 's', { auth: { in: 'query', name: 'apikey' } }, live('item0')).get('/a?x=1');
    expect(lines()[0].path).toBe('/a?x=1');
    expect(out.join('')).not.toContain('tok');
  });

  it('adds the error only when k6 reports one', async () => {
    const http = await import('./stubs/k6-http.js');
    http.responses.push({ status: 0, error: 'connection refused' });
    const ctx = makeContext(run, 's', {}, live('item0'));
    ctx.get('/a');
    ctx.get('/a');
    expect(lines().map((l) => [l.status, l.error])).toEqual([[0, 'connection refused'], [200, undefined]]);
  });

  it('redacts the auth token from the error, which k6 fills with the full URL', async () => {
    const http = await import('./stubs/k6-http.js');
    http.responses.push({ status: 0, error: 'Get "http://s/a?x=1&apikey=tok": dial tcp: connection refused' });
    makeContext(run, 's', { auth: { in: 'query', name: 'apikey' } }, live('item0')).get('/a?x=1');
    expect(out.join('')).not.toContain('tok');
    expect(lines()[0].error).toContain('connection refused');
  });

  it('redacts a token that needs URL encoding in both forms', async () => {
    globalThis.__ENV = { RESTLESS_AUTH_TOKEN: 'a b&c' };
    const http = await import('./stubs/k6-http.js');
    http.responses.push({ status: 0, error: 'Get ...apikey=a%20b%26c and a b&c' });
    makeContext(run, 's', { auth: { in: 'query', name: 'apikey' } }, live('item0')).get('/a');
    expect(out.join('')).not.toMatch(/a%20b%26c|a b&c/);
  });

  it('rounds ms to 2 decimals', async () => {
    const http = await import('./stubs/k6-http.js');
    http.responses.push({ timings: { duration: 12.345678 } });
    makeContext(run, 's', {}, live('item0')).get('/a');
    expect(lines()[0].ms).toBe(12.35);
  });

  it('writes nothing outside a load iteration or without live numbers', () => {
    makeContext(run, 's', {}, live(undefined)).get('/a');
    makeContext(run, 's', {}).get('/a');
    makeContext(run, 's', {}, { response() {} }).get('/a');
    expect(lines()).toEqual([]);
  });
});
