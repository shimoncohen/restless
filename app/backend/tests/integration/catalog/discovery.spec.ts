import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, beforeAll, beforeEach, afterAll, afterEach, it, expect, vi } from 'vitest';
import httpStatusCodes from 'http-status-codes';
import { stringify } from 'yaml';
import type { components } from '@openapi';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import { SERVICES } from '@common/constants';
import { apiKey } from '@src/catalog/models/environment';
import type { AppConfig } from '@common/appConfig';
import type { Discovery } from '@src/catalog/models/discovery';
import type { ServiceTarget } from '@src/kube/kubeClient';
import type { ScenarioSource } from '@src/scenarios/scenarioSource';
import { createTestApp, resetDb, testPrisma, type TestApp } from '@tests/helpers/testApp';

type Api = components['schemas']['api'];
type ApiDetail = components['schemas']['apiDetail'];
type ScanResult = components['schemas']['scanResult'];
type InstanceSpec = components['schemas']['instanceSpec'];

const petstore = JSON.parse(readFileSync('tests/fixtures/specs/petstore.json', 'utf8')) as { paths: Record<string, unknown> };
// A newer release that dropped /pets/{petId}.
const petstoreV2 = { ...petstore, info: { title: 'petstore', version: '2.0.0' }, paths: { '/pets': petstore.paths['/pets'] } };
const httpbinSpec = {
  openapi: '3.0.1',
  info: { title: 'httpbin', version: '1' },
  paths: { '/get': { get: {} }, '/uuid': { get: {} }, '/anything': { post: {} }, '/status/{code}': { get: {} } },
};

interface SpecServer {
  server: Server;
  base: string;
  spec: object;
  requests: number;
  yamlRequests: number;
}

async function specServer(): Promise<SpecServer> {
  const s = { spec: petstore, requests: 0, yamlRequests: 0 } as SpecServer;
  s.server = createServer((req, res) => {
    if (req.url === '/docs/api.json') {
      s.requests++;
      res.setHeader('content-type', 'application/json').end(JSON.stringify(s.spec));
    } else if (req.url === '/redirect') {
      res.writeHead(302, { location: '/httpbin.yaml' }).end();
    } else if (req.url === '/httpbin.yaml') {
      s.yamlRequests++;
      res.end(stringify(httpbinSpec));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => s.server.listen(0, '127.0.0.1', resolve));
  s.base = `http://127.0.0.1:${(s.server.address() as AddressInfo).port}`;
  return s;
}

const service = (namespace: string, name: string, appName: string | undefined, base: string): ServiceTarget => ({
  name,
  namespace,
  appName,
  ports: [{ baseUrl: base, name: undefined, number: 80 }],
  selector: {},
  labels: {},
});

describe('discovery', function () {
  let prisma: PrismaClient;
  let t: TestApp;
  let a: SpecServer;
  let b: SpecServer;
  let closed: string;

  beforeAll(async function () {
    prisma = testPrisma();
    [a, b] = await Promise.all([specServer(), specServer()]);
    const gone = createServer();
    await new Promise<void>((resolve) => gone.listen(0, '127.0.0.1', resolve));
    closed = `http://127.0.0.1:${(gone.address() as AddressInfo).port}`;
    await new Promise((resolve) => gone.close(resolve));
  });

  beforeEach(async function () {
    await resetDb(prisma);
    t = await createTestApp(prisma);
    a.spec = petstore;
    b.spec = petstore;
    a.requests = 0;
    a.yamlRequests = 0;
    // Two Helm releases of one service in two namespaces share the app name label.
    t.kube.services.set('team-a', [service('team-a', 'petstore-a', 'petstore', a.base), service('team-a', 'redis', undefined, closed)]);
    t.kube.services.set('team-b', [service('team-b', 'petstore-b', 'petstore', b.base)]);
  });

  afterEach(function () {
    vi.restoreAllMocks();
  });

  afterAll(async function () {
    for (const s of [a, b]) {
      s.server.closeAllConnections();
      await new Promise((resolve) => s.server.close(resolve));
    }
    await prisma.$disconnect();
  });

  const scan = async (): Promise<ScanResult> => {
    const response = await t.requestSender.scanEnvironment({ pathParams: { environment: 'dev' } });

    expect(response.status).toBe(httpStatusCodes.OK);
    expect(response).toSatisfyApiSpec();

    return response.body as ScanResult;
  };

  const getApi = async (name: string): Promise<ApiDetail> => {
    const response = await t.requestSender.getApi({ pathParams: { environment: 'dev', api: name } });

    expect(response.status).toBe(httpStatusCodes.OK);
    expect(response).toSatisfyApiSpec();

    return response.body as ApiDetail;
  };

  const getSpec = async (api: string, instance?: string): Promise<{ status: number; body: unknown }> =>
    t.requestSender.getApiSpec({ pathParams: { environment: 'dev', api }, ...(instance === undefined ? {} : { queryParams: { instance } }) });

  describe('scan', function () {
    it('should group the Services that share an app name label into one API, with an instance each', async function () {
      const result = await scan();

      expect(result).toEqual({
        apis: [
          { api: 'petstore', instance: 'team-a/petstore-a', result: 'new', reason: null },
          { api: 'petstore', instance: 'team-b/petstore-b', result: 'new', reason: null },
        ],
        errors: [],
        servicesWithoutSpec: 1,
      });
      await expect(prisma.api.findMany({ select: { name: true } })).resolves.toEqual([{ name: 'petstore' }]);

      const api = await getApi('petstore');

      expect(api).toMatchObject({
        name: 'petstore',
        environment: 'dev',
        source: 'scan',
        specHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) as unknown,
        status: 'missing',
        instanceCount: 2,
        versionCount: 1,
        goneCount: 0,
        endpointCount: 4,
        scenarioCount: 0,
        missingCount: 4,
        lastRun: null,
        scenarios: [],
      });
      expect(api.instances).toEqual([
        {
          name: 'team-a/petstore-a',
          namespace: 'team-a',
          service: 'petstore-a',
          baseUrl: a.base,
          specUrl: `${a.base}/docs/api.json`,
          specHash: api.specHash,
          lastSeenAt: expect.any(String) as unknown,
          current: true,
          differs: false,
        },
        {
          name: 'team-b/petstore-b',
          namespace: 'team-b',
          service: 'petstore-b',
          baseUrl: b.base,
          specUrl: `${b.base}/docs/api.json`,
          specHash: api.specHash,
          lastSeenAt: expect.any(String) as unknown,
          current: true,
          differs: false,
        },
      ]);
      expect(api.endpoints).toEqual([
        { method: 'GET', path: '/pets', operationId: 'listPets', isWrite: false, status: 'missing', scenarios: [] },
        { method: 'POST', path: '/pets', operationId: 'createPet', isWrite: true, status: 'missing', scenarios: [] },
        { method: 'GET', path: '/pets/{petId}', operationId: 'getPet', isWrite: false, status: 'missing', scenarios: [] },
        { method: 'DELETE', path: '/pets/{petId}', operationId: null, isWrite: true, status: 'missing', scenarios: [] },
      ]);
    });

    it('should split the Services that share a label but serve specs with different titles', async function () {
      b.spec = { ...petstore, info: { title: 'Nginx Status', version: '1' } };
      t.kube.services.set('team-a', [service('team-a', 'nginx-a', 'nginx', a.base)]);
      t.kube.services.set('team-b', [service('team-b', 'nginx-b', 'nginx', b.base)]);

      expect((await scan()).apis.map((e) => [e.api, e.instance])).toEqual([
        ['nginx-petstore', 'team-a/nginx-a'],
        ['nginx-status', 'team-b/nginx-b'],
      ]);
      expect((await getApi('nginx-petstore')).instanceCount).toBe(1);
    });

    it('should keep the API name of an instance whose spec title changed', async function () {
      await scan();
      a.spec = { ...petstore, info: { title: 'Pet Shop', version: '2' } };

      expect((await scan()).apis.map((e) => [e.api, e.instance, e.result])).toEqual([
        ['petstore', 'team-a/petstore-a', 'changed'],
        ['petstore', 'team-b/petstore-b', 'unchanged'],
      ]);
    });

    it('should move an instance whose label changed to the new name, and report only that row when its spec later fails', async function () {
      await scan();
      t.kube.services.set('team-a', [service('team-a', 'petstore-a', 'shop', a.base)]);

      expect((await scan()).apis.filter((e) => e.instance === 'team-a/petstore-a')).toEqual([
        { api: 'shop-petstore', instance: 'team-a/petstore-a', result: 'new', reason: null },
      ]);

      a.spec = { hello: 'world' };

      expect((await scan()).apis.filter((e) => e.instance === 'team-a/petstore-a').map((e) => [e.api, e.result])).toEqual([
        ['shop-petstore', 'noSpec'],
      ]);
      expect((await getApi('petstore')).instances.map((i) => [i.name, i.current])).toEqual([['team-b/petstore-b', true]]);
      expect((await getApi('shop-petstore')).instances.map((i) => i.current)).toEqual([true]);
    });

    it('should remove an API whose every Service moved to another API after a label change', async function () {
      await scan();
      t.kube.services.set('team-a', [service('team-a', 'petstore-a', 'shop', a.base)]);
      t.kube.services.set('team-b', [service('team-b', 'petstore-b', 'shop', b.base)]);

      await scan();

      const response = await t.requestSender.getApi({ pathParams: { environment: 'dev', api: 'petstore' } });

      expect(response.status).toBe(httpStatusCodes.NOT_FOUND);
      expect((await getApi('shop-petstore')).instances.map((i) => i.name)).toEqual(['team-a/petstore-a', 'team-b/petstore-b']);
      await expect(prisma.endpoint.count({ where: { api: { name: 'petstore' } } })).resolves.toBe(0);
    });

    it('should report a spec fetch that throws as that instance having no spec, and scan the others', async function () {
      await scan();
      const discovery = t.container.resolve<Discovery>(SERVICES.DISCOVERY) as unknown as { fetchSpec: (...args: unknown[]) => Promise<unknown> };
      const fetchSpec = discovery.fetchSpec.bind(discovery);
      vi.spyOn(discovery, 'fetchSpec').mockImplementation(async (...args: unknown[]) => {
        if ((args[0] as { baseUrl: string }[])[0]?.baseUrl === a.base) throw new Error('boom');
        return fetchSpec(...args);
      });

      expect((await scan()).apis.map((e) => [e.instance, e.result, e.reason])).toEqual([
        ['team-a/petstore-a', 'noSpec', 'cannot fetch the spec: boom'],
        ['team-b/petstore-b', 'unchanged', null],
      ]);
    });

    it('should store a spec as soon as it is fetched, without waiting for the other fetches', async function () {
      const discovery = t.container.resolve<Discovery>(SERVICES.DISCOVERY) as unknown as {
        fetchSpec: (...args: unknown[]) => Promise<unknown>;
        store: (...args: unknown[]) => Promise<unknown>;
      };
      const fetchSpec = discovery.fetchSpec.bind(discovery);
      const store = discovery.store.bind(discovery);
      let release: () => void = () => undefined;
      const stored = new Promise<void>((resolve) => (release = resolve));
      vi.spyOn(discovery, 'store').mockImplementation(async (...args: unknown[]) => {
        const result = await store(...args);
        if ((args[3] as { name: string }).name === 'team-a/petstore-a') release();
        return result;
      });
      vi.spyOn(discovery, 'fetchSpec').mockImplementation(async (...args: unknown[]) => {
        // team-b's fetch finishes only once team-a's spec is stored; storing after every fetch would never get there.
        if ((args[0] as { baseUrl: string }[])[0]?.baseUrl === b.base) await Promise.race([stored, new Promise((r) => setTimeout(r, 2000))]);
        return fetchSpec(...args);
      });
      const started = Date.now();

      expect((await scan()).apis.map((e) => e.result)).toEqual(['new', 'new']);
      expect(Date.now() - started).toBeLessThan(2000);
    });

    it('should report a Service seen before whose spec now fails, keeping it current with its last spec', async function () {
      await scan();
      const before = (await prisma.apiInstance.findFirstOrThrow({ where: { name: 'team-a/petstore-a' } })).lastSeenAt;
      a.spec = { hello: 'world' };

      const result = await scan();

      expect(result.apis[0]).toEqual({
        api: 'petstore',
        instance: 'team-a/petstore-a',
        result: 'noSpec',
        reason: `${a.base}/docs/api.json: no "openapi" or "swagger" version field`,
      });
      expect(result.servicesWithoutSpec).toBe(1);

      const after = await prisma.apiInstance.findFirstOrThrow({ where: { name: 'team-a/petstore-a' } });

      expect(after.lastSeenAt.getTime()).toBeGreaterThan(before.getTime());
      expect((await getApi('petstore')).instances[0]).toMatchObject({ name: 'team-a/petstore-a', current: true });
    });

    it('should build the endpoints from the newest spec version and mark the instances that run another', async function () {
      await scan();
      const first = await getApi('petstore');

      expect((await scan()).apis.slice(0, 2).map((e) => e.result)).toEqual(['unchanged', 'unchanged']);

      b.spec = petstoreV2;

      expect((await scan()).apis[1]).toEqual({ api: 'petstore', instance: 'team-b/petstore-b', result: 'changed', reason: null });

      const api = await getApi('petstore');

      expect(api.specHash).not.toBe(first.specHash);
      expect(api.versionCount).toBe(2);
      expect(api.instances.map((i) => [i.name, i.specHash === api.specHash, i.differs])).toEqual([
        ['team-a/petstore-a', false, true],
        ['team-b/petstore-b', true, false],
      ]);
      expect(api.endpoints.map((e) => `${e.method} ${e.path}`)).toEqual(['GET /pets', 'POST /pets']);
    });

    it('should not let a new instance of an old release become the newest version', async function () {
      await scan();
      b.spec = petstoreV2;
      await scan();
      const newest = (await getApi('petstore')).specHash;
      t.kube.services.set('team-b', [service('team-b', 'petstore-b', 'petstore', b.base), service('team-b', 'petstore-old', 'petstore', a.base)]);

      expect((await scan()).apis.map((e) => [e.instance, e.result])).toContainEqual(['team-b/petstore-old', 'new']);

      const api = await getApi('petstore');

      expect(api.specHash).toBe(newest);
      expect(api.endpoints).toHaveLength(2);
    });

    it('should fall back to the Service name when the label is not a valid API name', async function () {
      t.kube.services.set('team-a', [service('team-a', 'petstore-a', 'Pet_Store', a.base)]);
      t.kube.services.set('team-b', []);

      expect((await scan()).apis).toEqual([{ api: 'petstore-a-petstore', instance: 'team-a/petstore-a', result: 'new', reason: null }]);
    });

    it('should keep a gone instance listed, but leave it out of the status, the counts and the newest version', async function () {
      await scan();
      b.spec = petstoreV2;
      await scan();
      const v1 = (await getApi('petstore')).instances[0]?.specHash ?? '';
      // A scenario generated from the older version, which team-a/petstore-a still runs.
      t.container.resolve<ScenarioSource>(SERVICES.SCENARIOS).manifests.push({
        name: 'petstore-list',
        service: 'petstore',
        specHash: v1,
        endpoints: [{ method: 'GET', path: '/pets' }],
        goals: {},
      });

      expect((await getApi('petstore')).scenarios).toEqual([{ name: 'petstore-list', specHash: v1, status: 'outdated' }]);

      t.kube.services.set('team-b', []);
      await scan();
      const api = await getApi('petstore');

      expect(api.instances.map((i) => [i.name, i.current])).toEqual([
        ['team-a/petstore-a', true],
        ['team-b/petstore-b', false],
      ]);
      expect(api).toMatchObject({ instanceCount: 1, versionCount: 1, goneCount: 1, specHash: v1, endpointCount: 4 });
      expect(api.scenarios).toEqual([{ name: 'petstore-list', specHash: v1, status: 'ok' }]);
    });

    it('should not grey out the instances of a namespace whose scan failed', async function () {
      await scan();
      t.kube.forbidden.add('team-b');
      await scan();

      const api = await getApi('petstore');

      expect(api.instances.map((i) => i.current)).toEqual([true, true]);
      expect(api.goneCount).toBe(0);
    });

    it('should keep an instance current with its last spec while its Service gives no spec', async function () {
      await scan();
      const before = await getApi('petstore');
      a.spec = { hello: 'world' };
      await scan();

      expect((await getApi('petstore')).instances[0]).toMatchObject({
        name: 'team-a/petstore-a',
        current: true,
        specHash: before.instances[0]?.specHash,
      });
    });

    it('should report a namespace it cannot list and scan the others', async function () {
      t.kube.forbidden.add('team-b');

      const result = await scan();

      expect(result.errors).toEqual(['cannot list the Services of namespace team-b: HTTP 403: services is forbidden in namespace "team-b"']);
      expect(result.apis.map((e) => e.instance)).toEqual(['team-a/petstore-a']);
    });

    it('should report a spec with a NUL character like any other unusable spec', async function () {
      await scan();
      a.spec = { openapi: '3.0.1', paths: {}, info: { title: 'a\u0000' } };

      expect((await scan()).apis[0]).toMatchObject({
        result: 'noSpec',
        reason: `${a.base}/docs/api.json: a NUL character (\\u0000) cannot be stored`,
      });
    });

    it('should report an instance that cannot be saved, keep scanning the others and still record the scan', async function () {
      const discovery = t.container.resolve<Discovery>(SERVICES.DISCOVERY) as unknown as { store: (...args: unknown[]) => Promise<unknown> };
      const store = discovery.store.bind(discovery);
      vi.spyOn(discovery, 'store').mockImplementation(async (...args: unknown[]) => {
        if ((args[3] as { name: string }).name === 'team-b/petstore-b') throw new Error('write failed');
        return store(...args);
      });

      const result = await scan();

      expect(result.apis.map((e) => [e.instance, e.result])).toEqual([
        ['team-a/petstore-a', 'new'],
        ['team-b/petstore-b', 'error'],
      ]);
      expect(result.apis[1]?.reason).toBe('cannot store the instance');
      expect((await prisma.namespaceScan.findMany()).map((n) => n.namespace).sort()).toEqual(['team-a', 'team-b']);
      expect((await getApi('petstore')).endpointCount).toBe(4);
    });

    it('should report an API whose endpoints cannot be rebuilt and rebuild the others', async function () {
      t.kube.services.set('team-a', [service('team-a', 'petstore-a', 'petstore', a.base), service('team-a', 'other-a', 'other', a.base)]);
      const discovery = t.container.resolve<Discovery>(SERVICES.DISCOVERY) as unknown as { prisma: PrismaClient };
      const real = discovery.prisma;
      let failed = false;
      // Only the endpoint rebuild passes an array of operations to $transaction.
      discovery.prisma = new Proxy(real, {
        get: (target, key) => {
          if (key === '$transaction')
            return async (...args: unknown[]) => {
              if (Array.isArray(args[0]) && !failed) {
                failed = true;
                throw new Error('write failed');
              }
              return (target.$transaction as (...a: unknown[]) => Promise<unknown>)(...args);
            };
          const value: unknown = Reflect.get(target, key);
          return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      });

      const result = await scan();

      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toMatch(/^cannot rebuild the endpoints of (petstore|other-petstore): database error$/);
      expect([(await getApi('petstore')).endpointCount, (await getApi('other-petstore')).endpointCount].sort((x, y) => x - y)).toEqual([0, 4]);
    });

    it('should not fetch the spec URL of an API added by hand once its host is no longer allowed', async function () {
      const added = await t.requestSender.addApi({
        pathParams: { environment: 'dev' },
        requestBody: { name: 'go-httpbin', baseUrl: 'http://httpbin.test', specUrl: `${a.base}/httpbin.yaml` },
      });

      expect(added.status).toBe(httpStatusCodes.CREATED);

      a.yamlRequests = 0;
      const hosts = t.container.resolve<AppConfig>(SERVICES.APP_CONFIG).environments.find((e) => e.name === 'dev')?.allowedHosts as string[];
      const kept = [...hosts];
      hosts.splice(hosts.indexOf('127.0.0.1'), 1);

      try {
        const skipped = (await scan()).apis.filter((e) => e.api === 'go-httpbin');

        expect(skipped).toEqual([
          {
            api: 'go-httpbin',
            instance: 'manual',
            result: 'skipped',
            reason: "the spec URL's host 127.0.0.1 is not one of the dev allowed hosts",
          },
        ]);
        expect(a.yamlRequests).toBe(0);
      } finally {
        hosts.splice(0, hosts.length, ...kept);
      }
    });

    it('should keep an API added by hand when it lands after the scan read the manual names', async function () {
      const kubeList = t.kube.listServices.bind(t.kube);
      vi.spyOn(t.kube, 'listServices').mockImplementation(async (namespace: string) => {
        await prisma.api.upsert({
          where: apiKey('dev', 'petstore'),
          create: { environment: 'dev', name: 'petstore', source: 'manual' },
          update: {},
        });
        return kubeList(namespace);
      });

      const petstoreEntries = (await scan()).apis.filter((e) => e.api === 'petstore');

      expect(petstoreEntries.map((e) => e.result)).toEqual(['skipped', 'skipped']);
      await expect(prisma.apiInstance.count()).resolves.toBe(0);
    });

    it('should join a scan already running for the environment', async function () {
      const discovery = t.container.resolve<Discovery>(SERVICES.DISCOVERY);

      const [x, y] = await Promise.all([discovery.scan('dev'), discovery.scan('dev')]);

      expect(x).toEqual(y);
      expect(a.requests).toBe(1);
    });

    it('should answer 404 for an unknown environment', async function () {
      const response = await t.requestSender.scanEnvironment({ pathParams: { environment: 'nope' } });

      expect(response.status).toBe(httpStatusCodes.NOT_FOUND);
      expect(response.body).toEqual({ message: 'environment nope not found' });
    });

    it('should list nothing in an environment without scan namespaces or APIs', async function () {
      const response = await t.requestSender.scanEnvironment({ pathParams: { environment: 'prod' } });

      expect(response.body).toEqual({ apis: [], errors: [], servicesWithoutSpec: 0 });
    });
  });

  describe('add an API', function () {
    const add = async (body: components['schemas']['apiRequest']): Promise<{ status: number; body: unknown }> =>
      t.requestSender.addApi({ pathParams: { environment: 'dev' }, requestBody: body });

    it('should add an API without a spec, whose scenarios come from cURL or HAR', async function () {
      const response = await add({ name: 'go-httpbin', baseUrl: 'http://httpbin.test' });

      expect(response.status).toBe(httpStatusCodes.CREATED);
      expect(response).toSatisfyApiSpec();
      expect(response.body).toMatchObject({
        name: 'go-httpbin',
        source: 'manual',
        specHash: null,
        status: 'ok',
        instanceCount: 1,
        versionCount: 0,
        goneCount: 0,
        endpointCount: 0,
        scenarioCount: 3,
        instances: [
          {
            name: 'manual',
            namespace: null,
            service: null,
            baseUrl: 'http://httpbin.test',
            specUrl: null,
            specHash: null,
            current: true,
            differs: false,
          },
        ],
        scenarios: [
          { name: 'httpbin', specHash: null, status: 'ok' },
          { name: 'httpbin-flow', specHash: null, status: 'ok' },
          { name: 'httpbin-get', specHash: null, status: 'ok' },
        ],
      });
    });

    it('should add an API from a spec URL on an allowed host, match its scenarios, and refetch it on a scan', async function () {
      const response = await add({ name: 'go-httpbin', baseUrl: 'http://httpbin.test', specUrl: `${a.base}/httpbin.yaml` });

      expect(response.status).toBe(httpStatusCodes.CREATED);

      const api = response.body as ApiDetail;

      expect(api).toMatchObject({ status: 'missing', instanceCount: 1, endpointCount: 4, scenarioCount: 3, missingCount: 1 });
      expect(api.instances[0]).toMatchObject({ name: 'manual', specUrl: `${a.base}/httpbin.yaml`, specHash: api.specHash });
      expect(api.endpoints.map((e) => [e.path, e.status, e.scenarios])).toEqual([
        ['/get', 'ok', ['httpbin', 'httpbin-get']],
        ['/uuid', 'ok', ['httpbin', 'httpbin-flow', 'httpbin-get']],
        ['/anything', 'ok', ['httpbin']],
        ['/status/{code}', 'missing', []],
      ]);
      expect((await scan()).apis).toContainEqual({ api: 'go-httpbin', instance: 'manual', result: 'unchanged', reason: null });
      // Never scanned by namespace, so always current.
      expect((await getApi('go-httpbin')).instances[0]?.current).toBe(true);
    });

    it('should add an API from an uploaded YAML spec, with the same hash as the JSON one', async function () {
      await scan();
      const scanned = await getApi('petstore');

      const response = await add({ name: 'petstore-copy', baseUrl: 'http://httpbin.test', specText: stringify(petstore) });

      expect(response.status).toBe(httpStatusCodes.CREATED);
      expect(response.body).toMatchObject({ specHash: scanned.specHash, endpointCount: 4, instances: [{ name: 'manual', specUrl: null }] });
    });

    it('should keep an API added by hand when scanned Services have its name', async function () {
      await add({ name: 'petstore', baseUrl: 'http://httpbin.test' });

      const skipped = (await scan()).apis.filter((e) => e.result === 'skipped');

      expect(skipped).toEqual([
        { api: 'petstore', instance: 'team-a/petstore-a', result: 'skipped', reason: 'an API added by hand in dev is named petstore' },
        { api: 'petstore', instance: 'team-b/petstore-b', result: 'skipped', reason: 'an API added by hand in dev is named petstore' },
      ]);
      expect((await getApi('petstore')).instances.map((i) => i.name)).toEqual(['manual']);
    });

    it.each([
      [
        'a spec URL on a host outside the allowlist',
        { specUrl: 'http://elsewhere.test/docs/api.json' },
        "the spec URL's host elsewhere.test is not one of the dev allowed hosts",
      ],
      ['both a spec URL and a spec file', { specUrl: 'http://127.0.0.1/a.json', specText: '{}' }, 'give a spec URL or a spec file, not both'],
      [
        'a spec file with a NUL character',
        { specText: '{"openapi":"3.0.1","paths":{},"info":{"title":"a\\u0000"}}' },
        'the spec is not usable: a NUL character (\\u0000) cannot be stored',
      ],
      ['a spec file that is not a spec', { specText: 'hello' }, 'the spec is not usable: not an OpenAPI document'],
    ])('should refuse %s with 400', async function (_name, extra, message) {
      const response = await add({ name: 'x', baseUrl: 'http://httpbin.test', ...extra });

      expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect(response.body).toEqual({ message });
    });

    it('should refuse a spec URL that does not answer with a spec', async function () {
      const response = await add({ name: 'x', baseUrl: 'http://httpbin.test', specUrl: `${a.base}/nope.json` });

      expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect(response.body).toEqual({ message: `cannot fetch the spec: ${a.base}/nope.json answered 404` });
    });

    it('should refuse a name the environment already has with 409', async function () {
      await add({ name: 'x', baseUrl: 'http://httpbin.test' });

      const response = await add({ name: 'x', baseUrl: 'http://other.test' });

      expect(response.status).toBe(httpStatusCodes.CONFLICT);
      expect(response.body).toEqual({ message: 'dev already has an API named x' });
    });

    it('should answer 409 for one of two adds of the same name at once', async function () {
      const responses = await Promise.all([add({ name: 'x', baseUrl: 'http://httpbin.test' }), add({ name: 'x', baseUrl: 'http://other.test' })]);

      expect(responses.map((r) => r.status).sort((x, y) => x - y)).toEqual([httpStatusCodes.CREATED, httpStatusCodes.CONFLICT]);
    });

    it('should refuse a spec URL that is not a URL with 400', async function () {
      const response = await add({ name: 'x', baseUrl: 'http://httpbin.test', specUrl: 'http://[' });

      expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect(response.body).toEqual({ message: 'the spec URL is not a valid URL' });
    });

    it('should refuse a host outside the allowlist before any request is made', async function () {
      let requests = 0;
      const other = createServer((_req, res) => {
        requests++;
        res.end(JSON.stringify(petstore));
      });
      await new Promise<void>((resolve) => other.listen(0, resolve));

      try {
        const port = (other.address() as AddressInfo).port;
        const response = await add({ name: 'x', baseUrl: 'http://httpbin.test', specUrl: `http://localhost:${port}/docs/api.json` });

        expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
        expect(response.body).toEqual({ message: "the spec URL's host localhost is not one of the dev allowed hosts" });
        expect(requests).toBe(0);
      } finally {
        other.closeAllConnections();
        await new Promise((resolve) => other.close(resolve));
      }
    });

    it('should refuse a redirect from an allowed host and store nothing', async function () {
      const response = await add({ name: 'x', baseUrl: 'http://httpbin.test', specUrl: `${a.base}/redirect` });

      expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect((response.body as { message: string }).message).toMatch(/^cannot fetch the spec: .*\/redirect: /);
      expect(a.yamlRequests).toBe(0);
      await expect(prisma.api.count()).resolves.toBe(0);
    });

    // maxSpecMb is 1 in the test config, and the global body limit is 1mb: every quote of the spec is escaped in the request body.
    it('should accept an uploaded spec just under maxSpecMb even when its JSON wrapping is over the global body limit', async function () {
      const specText = JSON.stringify({ openapi: '3.0.1', paths: {}, info: { description: '"'.repeat(450_000) } });

      expect(Buffer.byteLength(specText)).toBeLessThan(1024 * 1024);
      expect(Buffer.byteLength(JSON.stringify(specText))).toBeGreaterThan(1024 * 1024);
      expect((await add({ name: 'big', baseUrl: 'http://httpbin.test', specText })).status).toBe(httpStatusCodes.CREATED);
    });

    it('should refuse an uploaded spec over maxSpecMb with 413', async function () {
      const specText = JSON.stringify({ openapi: '3.0.1', paths: {}, info: { description: 'x'.repeat(1024 * 1024) } });

      expect((await add({ name: 'big', baseUrl: 'http://httpbin.test', specText })).status).toBe(httpStatusCodes.REQUEST_TOO_LONG);
    });

    it('should refuse a name that is not a resource name, through the OpenAPI spec', async function () {
      const response = await add({ name: 'Not A Name', baseUrl: 'http://httpbin.test' });

      expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
    });
  });

  describe('delete an API', function () {
    const remove = async (api: string, environment = 'dev'): Promise<{ status: number; body: unknown }> =>
      t.requestSender.deleteApi({ pathParams: { environment, api } });

    it('should delete an API added by hand with its instance and endpoints', async function () {
      await t.requestSender.addApi({
        pathParams: { environment: 'dev' },
        requestBody: { name: 'petstore-manual', baseUrl: a.base, specUrl: `${a.base}/docs/api.json` },
      });

      const response = await remove('petstore-manual');

      expect(response.status).toBe(httpStatusCodes.NO_CONTENT);
      expect(response).toSatisfyApiSpec();
      expect((await t.requestSender.getApi({ pathParams: { environment: 'dev', api: 'petstore-manual' } })).status).toBe(httpStatusCodes.NOT_FOUND);
      await expect(prisma.apiInstance.count()).resolves.toBe(0);
      await expect(prisma.endpoint.count()).resolves.toBe(0);
    });

    it('should refuse to delete a scanned API, which the next scan would add back', async function () {
      await scan();

      const response = await remove('petstore');

      expect(response.status).toBe(httpStatusCodes.CONFLICT);
      expect(response).toSatisfyApiSpec();
      expect(response.body).toEqual({ message: 'petstore in dev was found by a scan; only an API added by hand can be deleted' });
      expect((await getApi('petstore')).instances).toHaveLength(2);
    });

    it('should answer 404 for an unknown API or environment', async function () {
      expect((await remove('nope')).body).toEqual({ message: 'API nope not found in dev' });
      expect((await remove('nope', 'nowhere')).status).toBe(httpStatusCodes.NOT_FOUND);
    });
  });

  describe('read', function () {
    it('should list the APIs by name with the newest run of their scenarios', async function () {
      await scan();
      await t.requestSender.addApi({ pathParams: { environment: 'dev' }, requestBody: { name: 'go-httpbin', baseUrl: 'http://httpbin.test' } });
      const run = await t.requestSender.createRun({
        requestBody: {
          environment: 'dev',
          items: [{ scenario: 'httpbin-get', profile: 'smoke', rate: 1, durationSec: 10 }],
          targets: { 'httpbin-get': 'http://httpbin.test' },
          startedBy: 'discovery test',
        },
      });

      const response = await t.requestSender.listApis({ pathParams: { environment: 'dev' } });

      expect(response.status).toBe(httpStatusCodes.OK);
      expect(response).toSatisfyApiSpec();

      const apis = response.body as Api[];
      const runId = (run.body as { id: string }).id;

      expect(apis.map((x) => [x.name, x.status, x.instanceCount, x.lastRun?.id ?? null])).toEqual([
        ['go-httpbin', 'ok', 1, runId],
        ['petstore', 'missing', 2, null],
      ]);
      expect(apis[0]?.lastRun).toEqual({ id: runId, state: 'starting', verdict: null, createdAt: expect.any(String) as unknown });
    });

    it("should serve the newest spec with its hash, or a chosen instance's, for the skills", async function () {
      await scan();
      b.spec = petstoreV2;
      await scan();
      const api = await getApi('petstore');

      const newest = await getSpec('petstore');

      expect(newest.status).toBe(httpStatusCodes.OK);
      expect(newest).toSatisfyApiSpec();
      expect(newest.body).toEqual({ instance: 'team-b/petstore-b', specHash: api.specHash, spec: petstoreV2 });

      const older = (await getSpec('petstore', 'team-a/petstore-a')).body as InstanceSpec;

      expect(older).toEqual({ instance: 'team-a/petstore-a', specHash: api.instances[0]?.specHash, spec: petstore });
    });

    it('should serve a spec with 17-digit numbers exactly as fetched', async function () {
      const precise = { ...petstore, info: { title: 'petstore', version: '1.0.0', 'x-score': 221.09576574778345 } };
      a.spec = precise;
      b.spec = precise;
      await scan();
      const api = await getApi('petstore');

      const response = await getSpec('petstore');

      expect(response.body).toEqual({ instance: 'team-a/petstore-a', specHash: api.specHash, spec: precise });
    });

    it.each([
      ['an unknown instance', 'petstore', 'team-c/x', 'petstore in dev has no instance team-c/x'],
      ['an API added without a spec', 'bare', undefined, 'bare in dev has no spec'],
      ['an instance without a spec', 'bare', 'manual', 'bare in dev has no spec for manual'],
      ['an unknown API', 'nope', undefined, 'API nope not found in dev'],
    ])('should answer 404 for the spec of %s', async function (_name, api, instance, message) {
      await scan();
      await t.requestSender.addApi({ pathParams: { environment: 'dev' }, requestBody: { name: 'bare', baseUrl: 'http://httpbin.test' } });

      const response = await getSpec(api, instance);

      expect(response.status).toBe(httpStatusCodes.NOT_FOUND);
      expect(response.body).toEqual({ message });
    });

    it.each([
      ['an unknown API', 'dev', 'nope', 'API nope not found in dev'],
      ['an unknown environment', 'nope', 'petstore', 'environment nope not found'],
    ])('should answer 404 for %s', async function (_name, environment, api, message) {
      const response = await t.requestSender.getApi({ pathParams: { environment, api } });

      expect(response.status).toBe(httpStatusCodes.NOT_FOUND);
      expect(response.body).toEqual({ message });
      expect((await t.requestSender.listApis({ pathParams: { environment: 'nope' } })).status).toBe(httpStatusCodes.NOT_FOUND);
    });
  });
});
