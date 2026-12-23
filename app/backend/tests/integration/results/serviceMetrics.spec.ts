import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, beforeAll, beforeEach, afterEach, afterAll, it, expect, vi } from 'vitest';
import type { components } from '@openapi';
import { SERVICES } from '@common/constants';
import type { AppConfig } from '@common/appConfig';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import { averageLimitQueries, matchers, podLimitQueries, podUsageQueries, rangeQueries, restartsQuery } from '@src/results/models/prometheus';
import { ServiceMetrics } from '@src/results/models/serviceMetrics';
import { createTestApp, resetDb, testPrisma, type TestApp } from '@tests/helpers/testApp';

type TargetMetrics = components['schemas']['targetServiceMetrics'];

const MS_PER_SEC = 1000;
const MS_PER_DAY = 86_400_000;
const DELAY_SEC = 90;
const SERVICE = 'orders-api-svc';

interface Recorded {
  namespace: string;
  selector: Record<string, string>;
  start: number;
  end: number;
}

const fixtureDir = (name: string): string => `tests/fixtures/prometheus/${name}`;
const recorded = (name: string): Recorded => JSON.parse(readFileSync(`${fixtureDir(name)}/window.json`, 'utf8')) as Recorded;
const reply = (name: string, file: string): string => readFileSync(`${fixtureDir(name)}/${file}.json`, 'utf8');

interface Stub {
  answers: Map<string, string>;
  server: Server;
  queries: string[];
  steps: string[];
  down: { value: boolean };
  restarts: { value: number | undefined };
  before: { run: (() => Promise<void>) | undefined };
  emptyFor: { pattern: string | undefined };
}

function recordedPrometheus(names: string[]): Stub {
  const answers = new Map<string, string>();
  for (const name of names) {
    const { namespace, selector, start, end } = recorded(name);
    const m = matchers(namespace, selector);
    for (const [series, query] of Object.entries(rangeQueries(m))) answers.set(query, reply(name, series));
    answers.set(restartsQuery(namespace, m, end - start), reply(name, 'restarts'));
  }
  const queries: string[] = [];
  const steps: string[] = [];
  const down = { value: false };
  const restarts: Stub['restarts'] = { value: undefined };
  const before: Stub['before'] = { run: undefined };
  const emptyFor: Stub['emptyFor'] = { pattern: undefined };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      void (async () => {
        if (down.value) return res.writeHead(503).end('unavailable');
        const form = new URLSearchParams(body);
        const query = form.get('query') ?? '';
        queries.push(query);
        const step = form.get('step');
        if (step !== null) steps.push(step);
        await before.run?.();
        const empty = JSON.stringify({ status: 'success', data: { resultType: 'matrix', result: [] } });
        const fractional = JSON.stringify({
          status: 'success',
          data: { resultType: 'vector', result: [{ metric: {}, value: [1, String(restarts.value)] }] },
        });
        const answer =
          emptyFor.pattern !== undefined && query.includes(emptyFor.pattern)
            ? undefined
            : restarts.value !== undefined && query.includes('kube_pod_container_status_restarts_total')
              ? fractional
              : answers.get(query);
        return res.writeHead(200, { 'content-type': 'application/json' }).end(answer ?? empty);
      })();
    });
  });
  return { answers, server, queries, steps, down, restarts, before, emptyFor };
}

describe('service metrics', function () {
  let prisma: PrismaClient;
  let t: TestApp;
  let config: AppConfig;
  let prometheus: Stub;
  let metrics: ServiceMetrics;

  const configure = (app: TestApp): AppConfig => {
    const appConfig = app.container.resolve<AppConfig>(SERVICES.APP_CONFIG);
    const dev = appConfig.environments.find((e) => e.name === 'dev');
    Object.assign(dev ?? {}, {
      scanNamespaces: ['team-a', 'team-b'],
      prometheusUrl: `http://127.0.0.1:${(prometheus.server.address() as AddressInfo).port}`,
    });
    return appConfig;
  };

  beforeAll(function () {
    prisma = testPrisma();
  });

  beforeEach(async function () {
    await resetDb(prisma);
    t = await createTestApp(prisma);
    metrics = t.container.resolve(ServiceMetrics);
    prometheus = recordedPrometheus(['orders-api', 'billing-api-5xx', 'not-reported']);
    await new Promise<void>((resolve) => prometheus.server.listen(0, '127.0.0.1', resolve));
    config = configure(t);
  });

  afterEach(function () {
    vi.useRealTimers();
    prometheus.server.closeAllConnections();
    prometheus.server.close();
  });

  afterAll(async function () {
    await prisma.$disconnect();
  });

  const baseUrl = (service: string, namespace: string): string => `http://${service}.${namespace}.svc.cluster.local`;

  const scanned = async (fixture: string, service = SERVICE): Promise<string> => {
    const { namespace, selector } = recorded(fixture);
    await prisma.api.create({
      data: {
        environment: 'dev',
        name: `${fixture}-api`,
        source: 'scan',
        instances: {
          create: { name: `${namespace}/${service}`, namespace, service, baseUrl: baseUrl(service, namespace), lastSeenAt: new Date() },
        },
      },
    });
    t.kube.services.set(namespace, [
      {
        name: service,
        namespace,
        appName: undefined,
        ports: [{ baseUrl: baseUrl(service, namespace), name: undefined, number: 80 }],
        selector,
        labels: {},
      },
    ]);
    return baseUrl(service, namespace);
  };

  const ended = async (
    targets: Record<string, string>,
    fixture = 'orders-api',
    over: { environment?: string; startedAt?: Date | null; endedAt?: Date } = {}
  ): Promise<string> => {
    const { start, end } = recorded(fixture);
    const id = crypto.randomUUID();
    await prisma.run.create({
      data: {
        id,
        environment: over.environment ?? 'dev',
        state: 'passed',
        startedBy: 'service metrics test',
        image: 'restless:test',
        pods: 1,
        peakRate: 10,
        targets,
        safety: { errorRate: 0.2, p99Ms: 5000 },
        startedAt: over.startedAt === undefined ? new Date(start * MS_PER_SEC) : over.startedAt,
        // The copy reads one minute past the end.
        endedAt: over.endedAt ?? new Date((end - 60) * MS_PER_SEC),
      },
    });
    return id;
  };

  const afterDelay = async (runId: string): Promise<Date> =>
    prisma.run.findUniqueOrThrow({ where: { id: runId } }).then((r) => new Date((r.endedAt as Date).getTime() + DELAY_SEC * MS_PER_SEC));

  const metricsOf = async (runId: string): Promise<TargetMetrics[]> => {
    const response = await t.requestSender.getRunResults({ pathParams: { runId } });

    expect(response.status).toBe(200);

    return (response.body as components['schemas']['runResults']).serviceMetrics;
  };

  describe('copying', function () {
    it('should copy all six series of a target whose Service publishes metrics, with the real points kept', async function () {
      // Assumed selector of the Service: app.kubernetes.io/name and app.kubernetes.io/instance of its pods, in team-a.
      const target = await scanned('orders-api');
      const runId = await ended({ orders: target });

      await metrics.copyDue(await afterDelay(runId));

      const [copied] = await metricsOf(runId);

      expect(copied).toMatchObject({ target: 'orders', status: 'ok', message: null, restarts: 0 });
      expect(copied?.copiedAt).not.toBeNull();
      expect(copied?.series.map((s) => [s.name, s.unit, s.points.length])).toEqual([
        ['cpu', 'cores', 21],
        ['memory', 'bytes', 21],
        ['p95Ms', 'ms', 21],
        ['rate', 'req/s', 21],
        ['errors5xx', 'req/s', 21],
      ]);

      const recordedMemory = (JSON.parse(reply('orders-api', 'memory')) as { data: { result: { values: [number, string][] }[] } }).data.result[0]
        ?.values;

      expect(copied?.series[1]?.points[0]).toEqual([recordedMemory?.[0]?.[0], Number(recordedMemory?.[0]?.[1])]);
    });

    it('should copy a run that ended before this backend started, from a fresh instance', async function () {
      const target = await scanned('orders-api');
      const runId = await ended({ orders: target });
      const app = await createTestApp(prisma);
      configure(app);
      t.kube.services.forEach((services, namespace) => app.kube.services.set(namespace, services));
      const restarted = app.container.resolve(ServiceMetrics);

      await restarted.copyDue(await afterDelay(runId));

      await expect(metricsOf(runId)).resolves.toMatchObject([{ status: 'ok' }]);
    });

    it('should show a target as pending until the delay after the run has passed, then copy it once', async function () {
      const target = await scanned('orders-api');
      const runId = await ended({ orders: target });
      const due = await afterDelay(runId);

      await metrics.copyDue(new Date(due.getTime() - MS_PER_SEC));
      // The view reads the real clock, and the recorded run ended on a fixed date: past the copy window, pending turns into notCopied.
      vi.useFakeTimers({ toFake: ['Date'], now: due.getTime() - MS_PER_SEC });

      await expect(metricsOf(runId)).resolves.toMatchObject([
        { target: 'orders', status: 'pending', message: null, copiedAt: null, restarts: null, series: [] },
      ]);
      expect(prometheus.queries).toEqual([]);

      await metrics.copyDue(due);
      const asked = prometheus.queries.length;
      await metrics.copyDue(due);

      expect(asked).toBe(12);
      expect(prometheus.queries).toHaveLength(asked);
    });

    it('should give a run that never started no metrics and ask nothing', async function () {
      const target = await scanned('orders-api');
      const runId = await ended({ orders: target }, 'orders-api', { startedAt: null });

      await metrics.copyDue(await afterDelay(runId));

      await expect(metricsOf(runId)).resolves.toEqual([]);
      expect(prometheus.queries).toEqual([]);
    });

    it('should leave a run that ended before Prometheus keeps data alone', async function () {
      const target = await scanned('orders-api');
      const runId = await ended({ orders: target });
      const old = new Date((await afterDelay(runId)).getTime() + 15 * MS_PER_DAY);

      await metrics.copyDue(old);

      expect(prometheus.queries).toEqual([]);
    });

    it('should copy a target whose Service serves no API spec, so no scan stored it', async function () {
      const { namespace, selector } = recorded('orders-api');
      const target = baseUrl(SERVICE, namespace);
      t.kube.services.set(namespace, [
        { name: SERVICE, namespace, appName: undefined, ports: [{ baseUrl: target, name: undefined, number: 80 }], selector, labels: {} },
      ]);
      const runId = await ended({ orders: target });

      await metrics.copyDue(await afterDelay(runId));

      await expect(metricsOf(runId)).resolves.toMatchObject([{ status: 'ok' }]);
    });

    it('should copy each target of a run on its own', async function () {
      const orders = await scanned('orders-api');
      const billing = await scanned('billing-api-5xx', 'billing-svc');
      const runId = await ended({ orders, billing, outside: 'http://elsewhere.test' });

      await metrics.copyDue(await afterDelay(runId));

      await expect(metricsOf(runId)).resolves.toMatchObject([
        { target: 'orders', status: 'ok' },
        { target: 'billing', status: 'ok' },
        { target: 'outside', status: 'notScanned' },
      ]);
    });
  });

  describe('limits and pods', function () {
    const { namespace, selector, start } = recorded('orders-api');
    const m = matchers(namespace, selector);
    const usage = podUsageQueries(m);
    const limits = podLimitQueries(namespace, m);
    const matrix = (...pods: { label: 'hostname' | 'pod'; pod: string; values: number[] }[]): string =>
      JSON.stringify({
        status: 'success',
        data: {
          resultType: 'matrix',
          result: pods.map((p) => ({ metric: { [p.label]: p.pod }, values: p.values.map((v, i) => [start + i * 30, String(v)]) })),
        },
      });
    const run = async (): Promise<string> => ended({ orders: await scanned('orders-api') });
    const podsOf = async (runId: string): Promise<{ pod: string; series: string[] }[]> =>
      (await metricsOf(runId))[0]?.pods.map((p) => ({ pod: p.pod, series: p.series.map((s) => s.name) })) ?? [];

    it("should store the average limits as series, and each pod's usage and limits as pod series", async function () {
      prometheus.answers.set(averageLimitQueries(namespace, m).cpu, matrix({ label: 'pod', pod: 'x', values: [1, 1] }));
      prometheus.answers.set(averageLimitQueries(namespace, m).memory, matrix({ label: 'pod', pod: 'x', values: [524_288_000, 524_288_000] }));
      prometheus.answers.set(usage.cpu, matrix({ label: 'hostname', pod: 'orders-1', values: [0.5, 0.6] }));
      prometheus.answers.set(usage.memory, matrix({ label: 'hostname', pod: 'orders-1', values: [100, 200] }));
      prometheus.answers.set(limits.cpu, matrix({ label: 'pod', pod: 'orders-1', values: [1, 1] }));
      prometheus.answers.set(limits.memory, matrix({ label: 'pod', pod: 'orders-1', values: [524_288_000, 524_288_000] }));
      const runId = await run();

      await metrics.copyDue(await afterDelay(runId));

      const [copied] = await metricsOf(runId);

      expect(copied).toMatchObject({ status: 'ok', message: null });
      expect(copied?.series.map((s) => [s.name, s.unit])).toEqual([
        ['cpu', 'cores'],
        ['memory', 'bytes'],
        ['p95Ms', 'ms'],
        ['rate', 'req/s'],
        ['errors5xx', 'req/s'],
        ['cpuLimit', 'cores'],
        ['memoryLimit', 'bytes'],
      ]);
      expect(copied?.series.find((s) => s.name === 'cpuLimit')?.points).toEqual([
        [start, 1],
        [start + 30, 1],
      ]);
      expect(copied?.pods).toEqual([
        {
          pod: 'orders-1',
          series: [
            {
              name: 'cpu',
              unit: 'cores',
              points: [
                [start, 0.5],
                [start + 30, 0.6],
              ],
            },
            {
              name: 'memory',
              unit: 'bytes',
              points: [
                [start, 100],
                [start + 30, 200],
              ],
            },
            {
              name: 'cpuLimit',
              unit: 'cores',
              points: [
                [start, 1],
                [start + 30, 1],
              ],
            },
            {
              name: 'memoryLimit',
              unit: 'bytes',
              points: [
                [start, 524_288_000],
                [start + 30, 524_288_000],
              ],
            },
          ],
        },
      ]);
    });

    it('should leave out the limit series, and still say ok, when the pods have no limits', async function () {
      prometheus.answers.set(usage.cpu, matrix({ label: 'hostname', pod: 'orders-1', values: [0.5] }));
      const runId = await run();

      await metrics.copyDue(await afterDelay(runId));

      const [copied] = await metricsOf(runId);

      expect(copied).toMatchObject({ status: 'ok', message: null });
      expect(copied?.series.map((s) => s.name)).toEqual(['cpu', 'memory', 'p95Ms', 'rate', 'errors5xx']);
      await expect(podsOf(runId)).resolves.toEqual([{ pod: 'orders-1', series: ['cpu'] }]);
    });

    it('should keep each of two pods with its own series, in pod order', async function () {
      prometheus.answers.set(
        usage.cpu,
        matrix({ label: 'hostname', pod: 'orders-b', values: [2] }, { label: 'hostname', pod: 'orders-a', values: [1] })
      );
      prometheus.answers.set(limits.cpu, matrix({ label: 'pod', pod: 'orders-a', values: [4] }));
      const runId = await run();

      await metrics.copyDue(await afterDelay(runId));

      await expect(podsOf(runId)).resolves.toEqual([
        { pod: 'orders-a', series: ['cpu', 'cpuLimit'] },
        { pod: 'orders-b', series: ['cpu'] },
      ]);
    });

    it('should give no pods when none reported', async function () {
      const runId = await run();

      await metrics.copyDue(await afterDelay(runId));

      await expect(metricsOf(runId)).resolves.toMatchObject([{ pods: [] }]);
    });

    it('should replace the pod rows, not add to them, when a target is copied again', async function () {
      prometheus.answers.set(
        usage.cpu,
        matrix({ label: 'hostname', pod: 'orders-a', values: [1] }, { label: 'hostname', pod: 'orders-b', values: [2] })
      );
      const runId = await run();
      await metrics.copyDue(await afterDelay(runId));

      await expect(podsOf(runId)).resolves.toHaveLength(2);

      prometheus.answers.set(usage.cpu, matrix({ label: 'hostname', pod: 'orders-c', values: [3] }));
      await prisma.runServiceMetricStatus.updateMany({ where: { runId }, data: { status: 'unavailable' } });
      await metrics.retry(runId);

      await expect(podsOf(runId)).resolves.toEqual([{ pod: 'orders-c', series: ['cpu'] }]);
      await expect(prisma.runServicePodMetric.count({ where: { runId } })).resolves.toBe(1);
    });
  });

  describe('picking runs up', function () {
    it('should not let runs without targets keep a newer run from being copied', async function () {
      const target = await scanned('orders-api');
      const empties = await Promise.all(
        Array.from({ length: 5 }, async (_, i) =>
          ended({}, 'orders-api', { endedAt: new Date((recorded('orders-api').end - 3600 + i) * MS_PER_SEC) })
        )
      );
      const normal = await ended({ orders: target });
      const later = await afterDelay(normal);

      await metrics.copyDue(later);
      await metrics.copyDue(later);

      await expect(metricsOf(normal)).resolves.toMatchObject([{ status: 'ok' }]);

      const marked = await prisma.run.findMany({ where: { id: { in: empties } }, select: { serviceMetricsCopiedAt: true } });

      expect(marked.every((r) => r.serviceMetricsCopiedAt !== null)).toBe(true);
    });

    it('should copy a target left without a status by a pass that did not finish, and then mark the run', async function () {
      const orders = await scanned('orders-api');
      const runId = await ended({ orders, outside: 'http://elsewhere.test' });
      await prisma.runServiceMetricStatus.create({ data: { runId, target: 'orders', status: 'notConfigured' } });

      await metrics.copyDue(await afterDelay(runId));

      await expect(metricsOf(runId)).resolves.toMatchObject([{ status: 'ok' }, { status: 'notScanned' }]);
      await expect(prisma.run.findUniqueOrThrow({ where: { id: runId } })).resolves.toMatchObject({
        serviceMetricsCopiedAt: expect.any(Date) as Date,
      });
    });

    it('should show a target of a run that ended before the copy window as notCopied, not pending', async function () {
      const orders = await scanned('orders-api');
      const runId = await ended({ orders }, 'orders-api', { endedAt: new Date(Date.now() - 15 * MS_PER_DAY) });

      await metrics.copyDue();

      await expect(metricsOf(runId)).resolves.toMatchObject([{ status: 'notCopied', copiedAt: null }]);
      expect(prometheus.queries).toEqual([]);
    });

    it('should step a window too long for 11000 points by a larger multiple of 30 s', async function () {
      const orders = await scanned('orders-api');
      const runId = await ended({ orders }, 'orders-api', { startedAt: new Date((recorded('orders-api').end - 12 * 86_400) * MS_PER_SEC) });

      await metrics.copyDue(await afterDelay(runId));

      expect(new Set(prometheus.steps)).toEqual(new Set(['120']));
    });
  });

  describe('statuses', function () {
    it('should keep a target ok without restarts, and drop the gaps of a series', async function () {
      const target = await scanned('billing-api-5xx', 'billing-svc');
      const runId = await ended({ billing: target }, 'billing-api-5xx');

      await metrics.copyDue(await afterDelay(runId));

      const [copied] = await metricsOf(runId);

      expect(copied).toMatchObject({ status: 'ok', message: null, restarts: null });

      const byName = Object.fromEntries((copied?.series ?? []).map((s) => [s.name, s.points]));

      expect(Object.keys(byName)).toEqual(['cpu', 'memory', 'p95Ms', 'rate', 'errors5xx']);
      // 11 of the 17 p95 points were NaN: no request finished in their minute.
      expect(byName.p95Ms).toHaveLength(6);
      expect(Math.max(...(byName.errors5xx ?? []).map((p) => p[1] ?? 0))).toBeCloseTo(0.0333, 3);
    });

    it('should say partial, naming the series, when another series has no data', async function () {
      prometheus.emptyFor.pattern = 'histogram_quantile';
      const target = await scanned('orders-api');
      const runId = await ended({ orders: target });

      await metrics.copyDue(await afterDelay(runId));

      await expect(metricsOf(runId)).resolves.toMatchObject([{ status: 'partial', message: 'no data for p95Ms', restarts: 0 }]);
    });

    it('should round the restarts, which increase() gives as fractions', async function () {
      prometheus.restarts.value = 1.2;
      const target = await scanned('orders-api');
      const runId = await ended({ orders: target });

      await metrics.copyDue(await afterDelay(runId));

      await expect(metricsOf(runId)).resolves.toMatchObject([{ restarts: 1 }]);
    });

    it('should say notScanned, not unavailable, for a target URL that does not parse', async function () {
      const runId = await ended({ broken: 'not a url' });

      await metrics.copyDue(await afterDelay(runId));

      await expect(metricsOf(runId)).resolves.toMatchObject([{ status: 'notScanned', message: 'the target URL is not valid' }]);
    });

    it('should say notScanned for a port the Service does not expose, without asking Prometheus', async function () {
      const target = await scanned('orders-api');
      const runId = await ended({ orders: `${target}:8443` });

      await metrics.copyDue(await afterDelay(runId));

      await expect(metricsOf(runId)).resolves.toMatchObject([{ status: 'notScanned', message: 'no Service in the cluster has this address' }]);
      expect(prometheus.queries).toEqual([]);
    });

    it('should say notReported when the Service publishes none of the series', async function () {
      const target = await scanned('not-reported');
      const runId = await ended({ silent: target }, 'not-reported');

      await metrics.copyDue(await afterDelay(runId));

      await expect(metricsOf(runId)).resolves.toMatchObject([
        { status: 'notReported', message: "no metrics from the Service's pods in the run window", restarts: null, series: [] },
      ]);
    });

    it('should say notReported for a Service that selects no pods, without asking Prometheus', async function () {
      const target = await scanned('orders-api');
      t.kube.services.set('team-a', [
        {
          name: SERVICE,
          namespace: 'team-a',
          appName: undefined,
          ports: [{ baseUrl: target, name: undefined, number: 80 }],
          selector: {},
          labels: {},
        },
      ]);
      const runId = await ended({ orders: target });

      await metrics.copyDue(await afterDelay(runId));

      await expect(metricsOf(runId)).resolves.toMatchObject([{ status: 'notReported', message: 'the Service selects no pods' }]);
      expect(prometheus.queries).toEqual([]);
    });

    it('should say notScanned for an address no Service in a scanned namespace has', async function () {
      await scanned('orders-api');
      const runId = await ended({ orders: 'http://other.team-a.svc.cluster.local' });

      await metrics.copyDue(await afterDelay(runId));

      await expect(metricsOf(runId)).resolves.toMatchObject([{ status: 'notScanned', message: 'no Service in the cluster has this address' }]);
    });

    it('should say notScanned for a manually added API, which has no Service', async function () {
      await prisma.api.create({
        data: {
          environment: 'dev',
          name: 'manual-api',
          source: 'manual',
          instances: { create: { name: 'manual', baseUrl: 'http://manual.test', lastSeenAt: new Date() } },
        },
      });
      const runId = await ended({ manual: 'http://manual.test' });

      await metrics.copyDue(await afterDelay(runId));

      await expect(metricsOf(runId)).resolves.toMatchObject([
        { status: 'notScanned', message: 'the target is not a Service in a namespace this environment scans' },
      ]);
    });

    it('should say notScanned when the Service is gone from the cluster or its namespace is no longer scanned', async function () {
      const target = await scanned('orders-api');
      t.kube.services.set('team-a', []);
      const gone = await ended({ orders: target });
      await metrics.copyDue(await afterDelay(gone));

      t.kube.services.delete('team-a');
      const dev = config.environments.find((e) => e.name === 'dev');
      Object.assign(dev ?? {}, { scanNamespaces: ['team-b'] });
      const unscanned = await ended({ orders: target });
      await metrics.copyDue(await afterDelay(unscanned));

      await expect(metricsOf(gone)).resolves.toMatchObject([{ status: 'notScanned', message: 'no Service in the cluster has this address' }]);
      await expect(metricsOf(unscanned)).resolves.toMatchObject([
        { status: 'notScanned', message: 'the target is not a Service in a namespace this environment scans' },
      ]);
    });

    it('should say notConfigured for an environment without a Prometheus URL', async function () {
      const target = await scanned('orders-api');
      const runId = await ended({ orders: target }, 'orders-api', { environment: 'prod' });

      await metrics.copyDue(await afterDelay(runId));

      await expect(metricsOf(runId)).resolves.toMatchObject([{ status: 'notConfigured', message: null }]);
      expect(prometheus.queries).toEqual([]);
    });

    it('should say unavailable with the reason when Prometheus answers with an error, and when Kubernetes cannot be read', async function () {
      const target = await scanned('orders-api');
      prometheus.down.value = true;
      const refused = await ended({ orders: target });
      await metrics.copyDue(await afterDelay(refused));

      prometheus.down.value = false;
      t.kube.forbidden.add('team-a');
      const forbidden = await ended({ orders: target });
      await metrics.copyDue(await afterDelay(forbidden));

      await expect(metricsOf(refused)).resolves.toMatchObject([
        { status: 'unavailable', message: 'Prometheus refused the query: HTTP 503', series: [] },
      ]);
      await expect(metricsOf(forbidden)).resolves.toMatchObject([{ status: 'unavailable', message: expect.stringContaining('HTTP 403') as string }]);
    });

    it('should say unavailable when Prometheus cannot be reached', async function () {
      const target = await scanned('orders-api');
      const dev = config.environments.find((e) => e.name === 'dev');
      Object.assign(dev ?? {}, { prometheusUrl: 'http://127.0.0.1:1' });
      const runId = await ended({ orders: target });

      await metrics.copyDue(await afterDelay(runId));

      await expect(metricsOf(runId)).resolves.toMatchObject([{ status: 'unavailable', message: 'cannot reach Prometheus' }]);

      const stored = await prisma.runServiceMetricStatus.findFirstOrThrow({ where: { runId } });

      expect(stored.message).not.toMatch(/127\.0\.0\.1|:1\b|ECONNREFUSED/);
    });
  });

  describe('retry', function () {
    it('should copy the unavailable targets again, replace their status, and leave the others as they were', async function () {
      const orders = await scanned('orders-api');
      const outside = 'http://elsewhere.test';
      const runId = await ended({ orders, outside });
      prometheus.down.value = true;
      await metrics.copyDue(await afterDelay(runId));
      const before = await metricsOf(runId);

      expect(before.map((m) => m.status)).toEqual(['unavailable', 'notScanned']);

      prometheus.down.value = false;
      const response = await t.requestSender.retryServiceMetrics({ pathParams: { runId } });

      expect(response.status).toBe(200);
      expect((response.body as TargetMetrics[]).map((m) => [m.target, m.status])).toEqual([
        ['orders', 'ok'],
        ['outside', 'notScanned'],
      ]);
      expect((response.body as TargetMetrics[])[1]?.copiedAt).toBe(before[1]?.copiedAt);
      await expect(metricsOf(runId)).resolves.toMatchObject([{ status: 'ok' }, { status: 'notScanned' }]);
      await expect(prisma.runServiceMetric.count({ where: { runId } })).resolves.toBe(6);
    });

    it('should keep a target unavailable with the new message when Prometheus is still down', async function () {
      const orders = await scanned('orders-api');
      const runId = await ended({ orders });
      prometheus.down.value = true;
      await metrics.copyDue(await afterDelay(runId));

      const response = await t.requestSender.retryServiceMetrics({ pathParams: { runId } });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject([{ status: 'unavailable', message: 'Prometheus refused the query: HTTP 503' }]);
    });

    it('should also copy a target that is still pending', async function () {
      const orders = await scanned('orders-api');
      const runId = await ended({ orders, outside: 'http://elsewhere.test' });
      await prisma.runServiceMetricStatus.create({ data: { runId, target: 'orders', status: 'ok' } });

      const response = await t.requestSender.retryServiceMetrics({ pathParams: { runId } });

      expect(response.status).toBe(200);
      expect((response.body as TargetMetrics[]).map((m) => m.status)).toEqual(['ok', 'notScanned']);
    });

    it('should let two overlapping retries replace the rows one after the other', async function () {
      const orders = await scanned('orders-api');
      const runId = await ended({ orders });
      prometheus.down.value = true;
      await metrics.copyDue(await afterDelay(runId));
      prometheus.down.value = false;

      const [first, second] = await Promise.all([
        t.requestSender.retryServiceMetrics({ pathParams: { runId } }),
        t.requestSender.retryServiceMetrics({ pathParams: { runId } }),
      ]);

      expect([first.status, second.status].filter((code) => code === 500)).toEqual([]);
      await expect(prisma.runServiceMetric.count({ where: { runId } })).resolves.toBe(6);
    });

    it('should answer 404, not 500, when the run is deleted while it is copied', async function () {
      const orders = await scanned('orders-api');
      const runId = await ended({ orders });
      prometheus.down.value = true;
      await metrics.copyDue(await afterDelay(runId));
      prometheus.down.value = false;
      prometheus.before.run = async () => {
        await prisma.run.deleteMany({ where: { id: runId } });
      };

      const response = await t.requestSender.retryServiceMetrics({ pathParams: { runId } });

      expect(response.status).toBe(404);
    });

    it('should answer 409 when no target is unavailable', async function () {
      const orders = await scanned('orders-api');
      const runId = await ended({ orders });
      await metrics.copyDue(await afterDelay(runId));

      const response = await t.requestSender.retryServiceMetrics({ pathParams: { runId } });

      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ message: `run ${runId} has no target whose metrics are unavailable or pending` });
    });

    it('should answer 409 for a run that has not ended', async function () {
      const orders = await scanned('orders-api');
      const runId = await ended({ orders });
      await prisma.run.update({ where: { id: runId }, data: { state: 'running', endedAt: null } });

      const response = await t.requestSender.retryServiceMetrics({ pathParams: { runId } });

      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ message: `run ${runId} has not ended` });
    });

    it('should answer 404 for an unknown run', async function () {
      const runId = crypto.randomUUID();

      const response = await t.requestSender.retryServiceMetrics({ pathParams: { runId } });

      expect(response.status).toBe(404);
    });
  });
});
