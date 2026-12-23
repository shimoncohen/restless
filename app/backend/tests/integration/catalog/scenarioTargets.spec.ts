import { describe, beforeAll, beforeEach, afterAll, afterEach, it, expect } from 'vitest';
import httpStatusCodes from 'http-status-codes';
import type { components } from '@openapi';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import { SERVICES } from '@common/constants';
import type { ServiceTarget } from '@src/kube/kubeClient';
import type { Manifest, ScenarioSource } from '@src/scenarios/scenarioSource';
import { createTestApp, resetDb, testPrisma, type TestApp } from '@tests/helpers/testApp';

type ScenarioTargets = components['schemas']['scenarioTargets'];

const GATEWAY_LABELS = { 'app.kubernetes.io/name': 'my-gateway' };
const NGINX_LABELS = { 'app.kubernetes.io/name': 'nginx' };

const manifest: Manifest = {
  name: 'gateway-items',
  service: 'my-gateway',
  endpoints: [{ method: 'GET', path: '/items' }],
  goals: {},
  sources: { items: { api: 'my-catalog', path: '/records', items: 'records', id: 'id' } },
  targets: {
    'my-gateway': { labels: GATEWAY_LABELS },
    'my-catalog': { labels: NGINX_LABELS, name: '*catalog-nginx*' },
  },
};

const service = (namespace: string, name: string, labels: Record<string, string>, baseUrls: string[]): ServiceTarget => ({
  name,
  namespace,
  appName: labels['app.kubernetes.io/name'],
  ports: baseUrls.map((baseUrl, i) => ({ baseUrl, name: i === 0 ? 'http-api' : 'metrics', number: i === 0 ? 8080 : 9090 })),
  selector: {},
  labels,
});

describe('scenario targets', function () {
  let prisma: PrismaClient;
  let t: TestApp;
  let scenarios: ScenarioSource;

  beforeAll(function () {
    prisma = testPrisma();
  });

  beforeEach(async function () {
    await resetDb(prisma);
    t = await createTestApp(prisma);
    scenarios = t.container.resolve<ScenarioSource>(SERVICES.SCENARIOS);
    scenarios.manifests.push(manifest);
  });

  afterEach(function () {
    scenarios.manifests.splice(scenarios.manifests.indexOf(manifest), 1);
  });

  afterAll(async function () {
    await prisma.$disconnect();
  });

  const addToCatalog = async (name: string, instances: { name: string; namespace: string | null; baseUrl: string }[]): Promise<void> => {
    await prisma.api.create({
      data: { environment: 'dev', name, source: 'manual', instances: { create: instances.map((i) => ({ ...i, lastSeenAt: new Date() })) } },
    });
  };

  const listTargets = async (scenario = manifest.name, environment = 'dev'): Promise<ScenarioTargets> => {
    const response = await t.requestSender.listScenarioTargets({ pathParams: { environment, scenario } });

    expect(response.status).toBe(httpStatusCodes.OK);
    expect(response).toSatisfyApiSpec();

    return response.body as ScenarioTargets;
  };

  it('should list the current catalog instances first, then the Services with every label of the selector, without repeats', async function () {
    await addToCatalog('my-gateway', [
      { name: 'manual', namespace: null, baseUrl: 'http://httpbin.test' },
      { name: 'team-x/my-gateway', namespace: 'team-x', baseUrl: 'http://httpbin.test:8081' },
    ]);
    t.kube.services.set('team-a', [
      service('team-a', 'my-gateway', { ...GATEWAY_LABELS, tier: 'edge' }, ['http://other.test', 'http://other.test:9090']),
      service('team-a', 'gateway-copy', { 'app.kubernetes.io/name': 'my-gateway-copy' }, ['http://other.test:8082']),
      service('team-a', 'old-gateway', GATEWAY_LABELS, ['http://httpbin.test']),
    ]);

    await expect(listTargets()).resolves.toEqual({
      targets: { 'my-gateway': ['http://httpbin.test', 'http://other.test', 'http://other.test:9090'], 'my-catalog': [] },
      errors: [],
    });
  });

  it('should list only the Services whose whole name fits the name pattern', async function () {
    t.kube.services.set('team-a', [
      service('team-a', 'team-a-catalog-nginx', NGINX_LABELS, ['http://other.test:8080']),
      service('team-a', 'catalog-nginx', NGINX_LABELS, ['http://other.test:8081']),
      service('team-a', 'tiles-nginx', NGINX_LABELS, ['http://other.test:8082']),
      service('team-a', 'catalog-nginx-metrics', { 'app.kubernetes.io/name': 'metrics' }, ['http://other.test:8083']),
    ]);

    expect((await listTargets()).targets['my-catalog']).toEqual(['http://other.test:8080', 'http://other.test:8081']);
  });

  describe('with a port in the selector', function () {
    const withPort = (port: string | number | undefined): Manifest => ({
      ...manifest,
      name: 'gateway-port',
      targets: { 'my-gateway': { labels: GATEWAY_LABELS, ...(port === undefined ? {} : { port }) } },
    });
    const urls = async (port: string | number | undefined): Promise<string[]> => {
      const withPorts = withPort(port);
      scenarios.manifests.push(withPorts);
      t.kube.services.set('team-a', [service('team-a', 'my-gateway', GATEWAY_LABELS, ['http://other.test:8080', 'http://other.test:9090'])]);
      return (await listTargets(withPorts.name)).targets['my-gateway'] ?? [];
    };

    it('should list only the URL of the port with that name', async function () {
      await expect(urls('metrics')).resolves.toEqual(['http://other.test:9090']);
    });

    it('should list only the URL of the port with that number', async function () {
      await expect(urls(8080)).resolves.toEqual(['http://other.test:8080']);
    });

    it('should list no URL of a Service without such a port', async function () {
      await expect(urls('grpc')).resolves.toEqual([]);
      await expect(urls(1234)).resolves.toEqual([]);
    });

    it('should list every port without a port in the selector', async function () {
      await expect(urls(undefined)).resolves.toEqual(['http://other.test:8080', 'http://other.test:9090']);
    });
  });

  it('should list the matching Services of every scanned namespace, but not of a namespace that is not scanned', async function () {
    t.kube.services.set('team-a', [service('team-a', 'my-gateway', GATEWAY_LABELS, ['http://other.test:8080'])]);
    t.kube.services.set('team-b', [service('team-b', 'my-gateway', GATEWAY_LABELS, ['http://other.test:8081'])]);
    t.kube.services.set('team-c', [service('team-c', 'my-gateway', GATEWAY_LABELS, ['http://other.test:8082'])]);

    expect((await listTargets()).targets['my-gateway']).toEqual(['http://other.test:8080', 'http://other.test:8081']);
  });

  it('should leave out the URLs whose host is not on the allowed hosts', async function () {
    await addToCatalog('my-gateway', [{ name: 'manual', namespace: null, baseUrl: 'http://elsewhere.test' }]);
    t.kube.services.set('team-a', [
      service('team-a', 'my-gateway', GATEWAY_LABELS, ['http://my-gateway.team-a.svc.cluster.local', 'http://other.test']),
    ]);

    expect((await listTargets()).targets['my-gateway']).toEqual(['http://other.test']);
  });

  it('should list only the catalog instances for a scenario without targets', async function () {
    await addToCatalog('go-httpbin', [{ name: 'manual', namespace: null, baseUrl: 'http://httpbin.test' }]);
    t.kube.services.set('team-a', [service('team-a', 'go-httpbin', { 'app.kubernetes.io/name': 'go-httpbin' }, ['http://other.test'])]);
    t.kube.forbidden.add('team-b');

    await expect(listTargets('httpbin')).resolves.toEqual({ targets: { 'go-httpbin': ['http://httpbin.test'] }, errors: [] });
  });

  it('should still list the catalog instances and the other namespaces when a namespace cannot be listed, and say why', async function () {
    await addToCatalog('my-gateway', [{ name: 'manual', namespace: null, baseUrl: 'http://httpbin.test' }]);
    t.kube.services.set('team-a', [service('team-a', 'my-gateway', GATEWAY_LABELS, ['http://other.test'])]);
    t.kube.forbidden.add('team-b');

    await expect(listTargets()).resolves.toEqual({
      targets: { 'my-gateway': ['http://httpbin.test', 'http://other.test'], 'my-catalog': [] },
      errors: ['cannot list the Services of namespace team-b: HTTP 403: services is forbidden in namespace "team-b"'],
    });
  });

  it('should answer 404 for an unknown scenario or environment', async function () {
    const unknownScenario = await t.requestSender.listScenarioTargets({ pathParams: { environment: 'dev', scenario: 'missing' } });
    const unknownEnvironment = await t.requestSender.listScenarioTargets({ pathParams: { environment: 'nowhere', scenario: manifest.name } });

    expect(unknownScenario.status).toBe(httpStatusCodes.NOT_FOUND);
    expect(unknownScenario).toSatisfyApiSpec();
    expect(unknownScenario.body).toMatchObject({ message: 'unknown scenario "missing"' });
    expect(unknownEnvironment.status).toBe(httpStatusCodes.NOT_FOUND);
    expect(unknownEnvironment.body).toMatchObject({ message: 'environment nowhere not found' });
  });
});
