import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, beforeAll, afterAll, it, expect } from 'vitest';
import { fetchSpecText } from '@src/catalog/models/specFetcher';

describe('fetchSpecText', () => {
  let server: Server;
  let base: string;
  let endlessClosed: Promise<void>;

  beforeAll(async () => {
    const routes: Record<string, (res: ServerResponse) => void> = {
      '/docs/api.json': (res) => res.end('{"openapi":"3.0.1","paths":{}}'),
      '/big': (res) => res.end('x'.repeat(2048)),
      '/endless': (res) => {
        endlessClosed = new Promise((resolve) => res.on('close', resolve));
        res.write('x'.repeat(512));
        const timer = setInterval(() => res.write('x'.repeat(512)), 10);
        res.on('close', () => clearInterval(timer));
      },
      '/slow': (res) => setTimeout(() => res.end('{}'), 1000),
      '/moved': (res) => res.writeHead(302, { location: '/docs/api.json' }).end(),
    };
    server = createServer((req, res) => (routes[req.url ?? ''] ?? ((r: ServerResponse): void => void r.writeHead(404).end('not found')))(res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('should return the body', async () => {
    await expect(fetchSpecText(`${base}/docs/api.json`, 1000, 1024)).resolves.toEqual({ text: '{"openapi":"3.0.1","paths":{}}' });
  });

  it('should name the status of a refused request', async () => {
    await expect(fetchSpecText(`${base}/nope`, 1000, 1024)).resolves.toEqual({ reason: `${base}/nope answered 404` });
  });

  it('should stop reading past the size cap', async () => {
    await expect(fetchSpecText(`${base}/big`, 1000, 1024)).resolves.toEqual({ reason: `${base}/big: the spec is over 1024 bytes` });
  });

  it('should stop reading a body that never ends once it is over the cap', async () => {
    const started = Date.now();

    await expect(fetchSpecText(`${base}/endless`, 5000, 1024)).resolves.toEqual({ reason: `${base}/endless: the spec is over 1024 bytes` });
    expect(Date.now() - started).toBeLessThan(2000);

    await endlessClosed;
  });

  it('should give up after the timeout', async () => {
    await expect(fetchSpecText(`${base}/slow`, 100, 1024)).resolves.toEqual({ reason: `${base}/slow: no answer within 100 ms` });
  });

  it('should refuse a redirect', async () => {
    await expect(fetchSpecText(`${base}/moved`, 1000, 1024)).resolves.toEqual({ reason: expect.stringMatching(/^http.*\/moved: /) as unknown });
  });

  it('should name the network error of an unreachable host', async () => {
    await expect(fetchSpecText('http://unknown.invalid/docs/api.json', 1000, 1024)).resolves.toEqual({
      reason: expect.stringMatching(/^http:\/\/unknown\.invalid\/docs\/api\.json: (ENOTFOUND|EAI_AGAIN)/) as unknown,
    });
  });
});
