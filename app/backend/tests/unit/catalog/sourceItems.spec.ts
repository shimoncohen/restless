import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, beforeAll, afterAll, beforeEach, afterEach, it, expect } from 'vitest';
import type { HttpStatusError } from '@common/errors';
import { ScenarioSource } from '@src/scenarios/scenarioSource';
import { fetchSourceItems, prepareRunSources, MAX_SOURCES_BYTES } from '@src/catalog/models/sourceItems';

const fixture = (name: string): string => readFileSync(path.resolve('../../tests/fixtures', name), 'utf8');

describe('sourceItems', () => {
  let scenarios: ScenarioSource;
  let server: Server;
  let base: string;
  const seen: IncomingMessage[] = [];
  let answer = (res: ServerResponse): void => void res.end(fixture('zones-api-zones.json'));

  beforeAll(async () => {
    scenarios = await ScenarioSource.load(path.resolve('../../scenarios'));
    server = createServer((req, res) => {
      seen.push(req);
      answer(res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const failure = async (promise: Promise<unknown>): Promise<HttpStatusError> => {
    try {
      await promise;
    } catch (err) {
      return err as HttpStatusError;
    }
    throw new Error('did not fail');
  };

  describe('fetchSourceItems', () => {
    it('should list id and label of each record, from the request the manifest declares and without any credential', async () => {
      answer = (res) => void res.end(fixture('zones-api-zones.json'));
      seen.length = 0;

      const items = await fetchSourceItems(scenarios, 'deliveries-api-writes', 'zones', base, 'test', 1000);

      expect(items.map((i) => i.label)).toEqual(['north-zone', 'south-zone']);
      expect(items[1]).toEqual({ id: '22222222-2222-2222-2222-222222222222', label: 'south-zone' });

      const url = new URL(seen[0]?.url ?? '', base);

      expect(url.searchParams.get('active')).toBe('true');
      expect(url.searchParams.get('limit')).toBe('1000');
      expect(seen[0]?.headers.authorization).toBeUndefined();
      expect(seen[0]?.headers.accept).toBe('application/json');
    });

    it('should give the same items as the runtime reads from the same answer', async () => {
      answer = (res) => void res.end(fixture('zones-api-zones.json'));
      const { itemsFrom } = (await import(path.resolve('../../scenarios/_lib/items.js'))) as {
        itemsFrom: (a: unknown, s: unknown) => { items: { id: string; label: string }[] };
      };
      const source = scenarios.sourcesOf('deliveries-api-writes').zones;

      const items = await fetchSourceItems(scenarios, 'deliveries-api-writes', 'zones', base, 'test', 1000);

      expect(items).toEqual(itemsFrom(JSON.parse(fixture('zones-api-zones.json')), source).items.map(({ id, label }) => ({ id, label })));
    });

    it('should read a single record, which some catalogs give as an object, as one item', async () => {
      answer = (res) => void res.end(fixture('zones-api-zones-single.json'));

      await expect(fetchSourceItems(scenarios, 'deliveries-api-writes', 'zones', base, 'test', 1000)).resolves.toHaveLength(1);
    });

    it('should list at most 1000 items', async () => {
      const records = Array.from({ length: 1200 }, (_, i) => ({ id: `id-${i}`, name: `P${i}` }));
      answer = (res) => void res.end(JSON.stringify({ data: { zones: records } }));

      await expect(fetchSourceItems(scenarios, 'deliveries-api-writes', 'zones', base, 'test', 1000)).resolves.toHaveLength(1000);
    });

    it.each([
      ['an answer that is not JSON', (res: ServerResponse): void => void res.end('<html>'), 'the answer is not JSON'],
      ['an error status', (res: ServerResponse): void => void res.writeHead(503).end('down'), 'answered 503'],
      ['an answer without the items', (res: ServerResponse): void => void res.end('{"error":{}}'), 'items path'],
      ['a redirect', (res: ServerResponse): void => void res.writeHead(302, { location: '/x' }).end(), 'cannot be read'],
    ])('should fail with 502 and the reason for %s', async (_, reply, reason) => {
      answer = reply;

      const err = await failure(fetchSourceItems(scenarios, 'deliveries-api-writes', 'zones', base, 'test', 1000));

      expect(err.status).toBe(502);
      expect(err.message).toContain(reason);
    });

    it('should fail with 502 when the source does not answer within the timeout', async () => {
      answer = (): void => undefined;

      const err = await failure(fetchSourceItems(scenarios, 'deliveries-api-writes', 'zones', base, 'test', 100));

      expect(err.status).toBe(502);
      expect(err.message).toContain('no answer within 100 ms');
    });

    it('should stop reading an answer over 16 MB and fail with 502', async () => {
      const chunk = Buffer.alloc(1024 * 1024, 'x');
      let written = 0;
      let closed = false;
      answer = (res) => {
        res.on('close', () => (closed = true));
        void (async () => {
          res.writeHead(200);
          while (!closed && written < 200) {
            written += 1;
            if (!res.write(chunk)) await new Promise((resolve) => res.once('drain', resolve).once('close', resolve));
          }
        })();
      };

      const err = await failure(fetchSourceItems(scenarios, 'deliveries-api-writes', 'zones', base, 'test', 5000));

      expect(err.status).toBe(502);
      expect(err.message).toContain('over 16 MB');
      expect(written).toBeLessThan(100);
    });

    it('should send a POST source its JSON body with a JSON content type', async () => {
      let received = { method: '', type: '', body: '', url: '' };
      answer = (res) => void res.end(JSON.stringify({ list: [{ id: 7, n: 'seven' }] }));
      server.once('request', (req) => {
        const parts: Buffer[] = [];
        req.on('data', (c: Buffer) => parts.push(c));
        req.on(
          'end',
          () =>
            (received = {
              method: req.method ?? '',
              type: req.headers['content-type'] ?? '',
              body: Buffer.concat(parts).toString(),
              url: req.url ?? '',
            })
        );
      });
      const post = {
        manifests: [{ name: 's' }],
        sourcesOf: () => ({
          q: { api: 'a', method: 'POST', path: '/search', query: { page: 1 }, body: { filter: 'x' }, items: 'list', id: 'id', label: 'n' },
        }),
        itemsOf: scenarios.itemsOf.bind(scenarios),
      } as unknown as ScenarioSource;

      const items = await fetchSourceItems(post, 's', 'q', base, 'test', 1000);

      expect(items).toEqual([{ id: 7, label: 'seven' }]);
      expect(received).toEqual({ method: 'POST', type: 'application/json', body: '{"filter":"x"}', url: '/search?page=1' });
    });

    describe('auth', () => {
      const TOKEN = 'made-up-token-123';
      let authDir: string;
      const withAuth = (auth?: { in: string; name: string }): ScenarioSource =>
        ({
          manifests: [{ name: 's' }],
          sourcesOf: () => ({ q: { api: 'a', path: '/search', items: 'list', id: 'id', ...(auth ? { auth } : {}) } }),
          itemsOf: () => [],
        }) as unknown as ScenarioSource;
      const mountToken = (environment: string): void => {
        mkdirSync(path.join(authDir, environment));
        writeFileSync(path.join(authDir, environment, 'token'), `${TOKEN}\n`);
      };

      beforeEach(() => {
        authDir = mkdtempSync(path.join(tmpdir(), 'restless-auth-'));
        process.env.RESTLESS_AUTH_DIR = authDir;
        answer = (res) => void res.end('{"list":[]}');
        seen.length = 0;
      });

      afterEach(() => {
        delete process.env.RESTLESS_AUTH_DIR;
      });

      it('should send the environment token in the declared header', async () => {
        mountToken('dev');

        await fetchSourceItems(withAuth({ in: 'header', name: 'x-api-key' }), 's', 'q', base, 'dev', 1000);

        expect(seen[0]?.headers['x-api-key']).toBe(TOKEN);
        expect(seen[0]?.url).toBe('/search');
      });

      it('should send the environment token in the declared query parameter', async () => {
        mountToken('dev');

        await fetchSourceItems(withAuth({ in: 'query', name: 'token' }), 's', 'q', base, 'dev', 1000);

        expect(new URL(seen[0]?.url ?? '', base).searchParams.get('token')).toBe(TOKEN);
        expect(seen[0]?.headers['x-api-key']).toBeUndefined();
      });

      it('should send no token to a source that declares no auth, even when one is mounted', async () => {
        mountToken('dev');

        await fetchSourceItems(withAuth(), 's', 'q', base, 'dev', 1000);

        expect(seen[0]?.url).toBe('/search');
        expect(JSON.stringify(seen[0]?.headers)).not.toContain(TOKEN);
      });

      it('should fail naming the environment, and send nothing, when auth is declared and no token is mounted', async () => {
        const err = await failure(fetchSourceItems(withAuth({ in: 'header', name: 'x-api-key' }), 's', 'q', base, 'dev', 1000));

        expect(err.status).toBe(502);
        expect(err.message).toContain('environment "dev"');
        expect(seen).toHaveLength(0);
      });

      it('should never put the token in an error, even when the source answers 401 or cannot be reached', async () => {
        mountToken('dev');
        answer = (res) => void res.writeHead(401).end(TOKEN);
        const rejected = await failure(fetchSourceItems(withAuth({ in: 'query', name: 'token' }), 's', 'q', base, 'dev', 1000));
        const down = await failure(fetchSourceItems(withAuth({ in: 'query', name: 'token' }), 's', 'q', 'http://127.0.0.1:1', 'dev', 1000));

        expect(rejected.message).toContain('answered 401');
        expect(rejected.message).not.toContain(TOKEN);
        expect(down.message).not.toContain(TOKEN);
      });
    });

    it.each([
      ['an unknown scenario', 'nope', 'zones'],
      ['an unknown source', 'deliveries-api-writes', 'nope'],
    ])('should fail with 404 for %s', async (_, scenario, source) => {
      const err = await failure(fetchSourceItems(scenarios, scenario, source, base, 'test', 1000));

      expect(err.status).toBe(404);
    });
  });

  describe('prepareRunSources', () => {
    const SOUTH = '22222222-2222-2222-2222-222222222222';
    const run = (values: Record<string, string[]> | undefined): Parameters<typeof prepareRunSources>[1] => ({
      runId: 'r',
      items: [{ scenario: 'deliveries-api-writes', profile: 'load', rate: 5, durationSec: 60, ...(values ? { values } : {}) }],
      targets: { 'deliveries-api-writes': 'http://x', 'zones-api': base },
      safety: { errorRate: 0.2, p99Ms: 5000 },
    });
    const fileOf = (
      file: Buffer | undefined
    ): Record<string, { items: { id: string; fields: Record<string, string> }[]; stats: unknown; boxes: Record<string, unknown[]> }> =>
      JSON.parse(gunzipSync(file as Buffer).toString('utf8')) as never;
    const ids = async (values: Record<string, string[]> | undefined, restart: boolean): Promise<(string | number)[] | undefined> =>
      (await prepareRunSources(scenarios, run(values), restart, 'test')).items[0]?.values?.zone;
    const listed = async (): Promise<string[]> =>
      fileOf((await prepareRunSources(scenarios, run(undefined), false, 'test')).file)['deliveries-api-writes/zones']?.items.map((i) => i.id) ?? [];

    it('should gzip the items with their used fields, the stats and one box per area, keyed by scenario and source', async () => {
      answer = (res) => void res.end(fixture('zones-api-zones.json'));

      const { file } = await prepareRunSources(scenarios, run(undefined), false, 'test');
      const entry = fileOf(file)['deliveries-api-writes/zones'];

      expect(entry?.items.map((i) => Object.keys(i.fields).sort())).toEqual([
        ['area', 'service'],
        ['area', 'service'],
      ]);
      expect(entry?.stats).toEqual({ items: 2, dropped: 0 });
      expect(entry?.boxes.area).toHaveLength(2);
      expect(Object.keys(entry?.boxes.area?.[0] ?? {}).sort()).toEqual(['maxLat', 'maxLon', 'minLat', 'minLon']);
    });

    it('should accept picked ids the source lists and keep them as they are', async () => {
      answer = (res) => void res.end(fixture('zones-api-zones.json'));

      await expect(ids({ zone: [SOUTH] }, false)).resolves.toEqual([SOUTH]);
    });

    it('should refuse an id the source no longer lists, naming the item and the id', async () => {
      answer = (res) => void res.end(fixture('zones-api-zones.json'));

      const err = await failure(prepareRunSources(scenarios, run({ zone: [SOUTH, 'gone-1'] }), false, 'test'));

      expect(err.status).toBe(400);
      expect(err.message).toContain('items[0]');
      expect(err.message).toContain('gone-1');
      expect(err.message).not.toContain('22222222');
    });

    it('should return no file and read nothing for a scenario without sources', async () => {
      const noSource = scenarios.manifests.find((m) => m.sources === undefined)?.name as string;
      const plain = { ...run(undefined), items: [{ scenario: noSource, profile: 'load', rate: 5, durationSec: 60 }] };
      seen.length = 0;

      const out = await prepareRunSources(scenarios, plain, false, 'test');

      expect(out.file).toBeUndefined();
      expect(seen).toHaveLength(0);
    });

    it.each([
      ['an error status', (res: ServerResponse): void => void res.writeHead(503).end(), 'answered 503'],
      ['an answer that is not JSON', (res: ServerResponse): void => void res.end('<html>'), 'the answer is not JSON'],
      ['no answer', (res: ServerResponse): void => void res.destroy(), 'cannot be read'],
    ])('should fail with 502 and the reason, not 400, for %s', async (_, reply, reason) => {
      answer = reply;

      const err = await failure(prepareRunSources(scenarios, run({ zone: ['a'] }), false, 'test'));

      expect(err.status).toBe(502);
      expect(err.message).toContain('source "zones" cannot be read');
      expect(err.message).toContain(reason);
    });

    it('should refuse with 400 a source that lists no item', async () => {
      answer = (res) => void res.end('{"data":{"zones":[]}}');

      const err = await failure(prepareRunSources(scenarios, run(undefined), false, 'test'));

      expect(err.status).toBe(400);
      expect(err.message).toContain('lists no item');
    });

    it('should refuse with 400 when the target of the source api is missing', async () => {
      const err = await failure(prepareRunSources(scenarios, { ...run(undefined), targets: { 'deliveries-api-writes': 'http://x' } }, false, 'test'));

      expect(err.status).toBe(400);
      expect(err.message).toContain('no target URL for api "zones-api"');
    });

    it('should read a source once for several items of the scenario, and distinct sources in parallel', async () => {
      const waiting: ServerResponse[] = [];
      answer = (res) => {
        waiting.push(res);
        // A sequential reader never sends the second request, so the first would wait out its timeout.
        if (waiting.length === 2) waiting.splice(0).forEach((r) => r.end(JSON.stringify({ list: [{ id: 'a' }] })));
      };
      const def = (path: string) => ({ api: 'x', path, items: 'list', id: 'id' });
      const two = {
        manifests: [{ name: 's', params: { p: { source: 'one' }, q: { source: 'two' } } }],
        sourcesOf: () => ({ one: def('/1'), two: def('/2') }),
        loadedOf: (a: { list: { id: string }[] }) => ({ items: a.list.map((i) => ({ ...i, label: i.id, fields: {} })), skipped: 0 }),
        prepareSources: (_: string, loaded: Record<string, { items: unknown[] }>) => ({
          sources: Object.fromEntries(Object.entries(loaded).map(([k, v]) => [k, v.items])),
          stats: {},
          droppedIds: {},
          boxes: {},
        }),
        checkValues: () => undefined,
      } as unknown as ScenarioSource;
      seen.length = 0;

      await prepareRunSources(
        two,
        {
          runId: 'r',
          items: [
            { scenario: 's', profile: 'load', rate: 5, durationSec: 60, values: { p: ['a'], q: ['a'] } },
            { scenario: 's', profile: 'load', rate: 5, durationSec: 60, values: { p: ['a'] } },
          ],
          targets: { x: base },
          safety: { errorRate: 0.2, p99Ms: 5000 },
        },
        false,
        'test'
      );

      expect(seen.map((r) => r.url).sort((a, b) => String(a).localeCompare(String(b)))).toEqual(['/1', '/2']);
    });

    describe('on restart', () => {
      it('should keep a picked item the source still lists', async () => {
        answer = (res) => void res.end(fixture('zones-api-zones.json'));

        await expect(ids({ zone: [SOUTH] }, true)).resolves.toEqual([SOUTH]);
      });

      it('should replace a picked item that is gone with another listed item that is not picked, in its place', async () => {
        answer = (res) => void res.end(fixture('zones-api-zones.json'));
        const other = (await listed()).find((id) => id !== SOUTH);

        const out = await prepareRunSources(scenarios, run({ zone: ['gone-1', SOUTH] }), true, 'test');

        expect(out.items[0]?.values?.zone).toEqual([other, SOUTH]);
        expect(out.replaced).toEqual(['items[0] zone: gone-1']);
      });

      it('should replace an item the source lists without a usable area', async () => {
        const doc = JSON.parse(fixture('zones-api-zones.json')) as { data: { zones: Record<string, string>[] } };
        const records = doc.data.zones;
        (records[0] as Record<string, string>).area = '{not json';
        const brokenId = records[0]?.id as string;
        const goodId = records[1]?.id as string;
        answer = (res) => void res.end(JSON.stringify(doc));

        await expect(ids({ zone: [brokenId] }, true)).resolves.toEqual([goodId]);
        await expect(ids({ zone: [brokenId] }, false).catch((e: HttpStatusError) => e.status)).resolves.toBe(400);
      });

      it('should fail with 400 naming the item, param and ids when no other item is left to take the place', async () => {
        answer = (res) => void res.end(fixture('zones-api-zones.json'));
        const all = await listed();

        const err = await failure(prepareRunSources(scenarios, run({ zone: [...all, 'gone-1', 'gone-2'] }), true, 'test'));

        expect(err.status).toBe(400);
        expect(err.message).toContain('items[0]: values.zone');
        expect(err.message).toContain('gone-1, gone-2');
        expect(err.message).toContain('no other usable item');
      });

      it('should leave an item without picks as it is', async () => {
        answer = (res) => void res.end(fixture('zones-api-zones.json'));

        await expect(ids(undefined, true)).resolves.toBeUndefined();
      });
    });

    it('should refuse a source whose gzipped size is over the limit, naming it and the size', async () => {
      // Random-looking text does not compress, so the answer's size is the file's.
      const filler = randomBytes(1_500_000).toString('base64');
      const doc = JSON.parse(fixture('zones-api-zones.json')) as { data: { zones: Record<string, string>[] } };
      const records = doc.data.zones;
      (records[0] as Record<string, string>).service = filler;
      answer = (res) => void res.end(JSON.stringify(doc));

      const err = await failure(prepareRunSources(scenarios, run(undefined), false, 'test'));

      expect(err.status).toBe(400);
      expect(err.message).toMatch(
        new RegExp(
          `^sources of deliveries-api-writes/zones are \\d+ bytes compressed, over ${MAX_SOURCES_BYTES}; narrow the source query \\(its page size\\)$`
        )
      );
    });
  });
});
