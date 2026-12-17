import { createHash, randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ApiException } from '@kubernetes/client-node';
import { describe, beforeAll, beforeEach, afterAll, it, expect, vi } from 'vitest';
import httpStatusCodes from 'http-status-codes';
import type { components, operations } from '@openapi';
import type { PrismaClient, RunState } from '@src/db/prisma/generated/client/client';
import { createTestApp, resetDb, testPrisma, type TestApp } from '@tests/helpers/testApp';

type RunRequest = components['schemas']['runRequest'];
type Run = components['schemas']['run'];
type ListQuery = NonNullable<operations['listRuns']['parameters']['query']>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const runRequest = (overrides: Partial<RunRequest> = {}): RunRequest => ({
  environment: 'dev',
  items: [{ scenario: 'httpbin', profile: 'load', rate: 50, durationSec: 60 }],
  targets: { httpbin: 'http://httpbin.test:8080' },
  startedBy: 'integration test',
  ...overrides,
});

describe('runs', function () {
  let prisma: PrismaClient;
  let t: TestApp;

  const counts = async (): Promise<{ runs: number; items: number; locks: number }> => ({
    runs: await prisma.run.count(),
    items: await prisma.runItem.count(),
    locks: await prisma.targetLock.count(),
  });

  const seedRun = async (id: string, environment: string, state: RunState, createdAt: Date): Promise<void> => {
    await prisma.run.create({
      data: {
        id,
        environment,
        state,
        startedBy: 'seed',
        image: 'img',
        pods: 1,
        peakRate: 1,
        targets: {},
        safety: { errorRate: 0.2, p99Ms: 5000 },
        createdAt,
      },
    });
  };

  beforeAll(function () {
    prisma = testPrisma();
  });

  beforeEach(async function () {
    await resetDb(prisma);
    t = await createTestApp(prisma);
  });

  afterAll(async function () {
    await prisma.$disconnect();
  });

  describe('Happy Path', function () {
    it('should create the run as starting with its items and lock, and create its Job', async function () {
      const response = await t.requestSender.createRun({ requestBody: runRequest() });

      expect(response.status).toBe(httpStatusCodes.CREATED);
      expect(response).toSatisfyApiSpec();

      const run = response.body as Run;

      expect(run.id).toMatch(UUID);
      expect(run).toMatchObject({
        environment: 'dev',
        state: 'starting',
        startedBy: 'integration test',
        image: 'restless-runner:test',
        pods: 1,
        peakRate: 50,
        targets: { httpbin: 'http://httpbin.test:8080/' },
        safety: { errorRate: 0.2, p99Ms: 5000 },
        reason: null,
        exitCodes: null,
        restartedFrom: null,
        startedAt: null,
        endedAt: null,
        items: [{ scenario: 'httpbin', profile: 'load', rate: 50, durationSec: 60 }],
      });
      expect([...t.kube.jobs.keys()]).toEqual([`restless-${run.id}`]);
      expect(t.kube.jobs.get(`restless-${run.id}`)?.spec).toMatchObject({ completions: 1, activeDeadlineSeconds: 540 });
      await expect(prisma.targetLock.findMany({ select: { target: true, runId: true } })).resolves.toEqual([
        { target: 'httpbin.test', runId: run.id },
      ]);
    });

    it('should store only the hash of the upload token, and give the token to the pods through a Secret', async function () {
      const run = (await t.requestSender.createRun({ requestBody: runRequest() })).body as Run;
      const token = t.kube.secrets.get(`restless-${run.id}`)?.stringData?.token ?? '';
      const row = await prisma.run.findUniqueOrThrow({ where: { id: run.id } });

      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(row.uploadTokenHash).toBe(createHash('sha256').update(token).digest('hex'));
      expect(t.kube.jobs.get(`restless-${run.id}`)?.spec?.suspend).toBe(false);
      expect(JSON.stringify(t.kube.jobs.get(`restless-${run.id}`))).not.toContain(token);
    });

    it('should keep the goals and start a production run when the typed name matches', async function () {
      const response = await t.requestSender.createRun({
        requestBody: runRequest({
          environment: 'prod',
          confirmEnvironment: 'prod',
          items: [{ scenario: 'httpbin', profile: 'smoke', rate: 2, durationSec: 30, goals: { p95Ms: 300 } }],
          overall: { errorRate: 0.02 },
        }),
      });

      expect(response.status).toBe(httpStatusCodes.CREATED);
      expect(response).toSatisfyApiSpec();
      expect(response.body).toMatchObject({
        environment: 'prod',
        overall: { errorRate: 0.02 },
        safety: { errorRate: 0.05, p99Ms: 2000 },
        items: [{ scenario: 'httpbin', profile: 'smoke', rate: 2, durationSec: 30, goals: { p95Ms: 300 } }],
      });
    });

    it('should get a run by id', async function () {
      const created = (await t.requestSender.createRun({ requestBody: runRequest() })).body as Run;

      const response = await t.requestSender.getRun({ pathParams: { runId: created.id } });

      expect(response.status).toBe(httpStatusCodes.OK);
      expect(response).toSatisfyApiSpec();
      expect(response.body).toEqual(created);
    });

    it('should list runs newest first, filtered by environment and state, and paginated', async function () {
      await seedRun('run-a', 'dev', 'finished', new Date('2026-11-01T10:00:00Z'));
      await seedRun('run-b', 'dev', 'running', new Date('2026-11-02T10:00:00Z'));
      await seedRun('run-c', 'prod', 'error', new Date('2026-11-03T10:00:00Z'));
      const ids = async (queryParams: ListQuery): Promise<[string[], number]> => {
        const response = await t.requestSender.listRuns({ queryParams });

        expect(response.status).toBe(httpStatusCodes.OK);
        expect(response).toSatisfyApiSpec();

        const body = response.body as components['schemas']['runList'];
        return [body.items.map((run) => run.id), body.total];
      };

      await expect(ids({})).resolves.toEqual([['run-c', 'run-b', 'run-a'], 3]);
      await expect(ids({ environment: 'dev' })).resolves.toEqual([['run-b', 'run-a'], 2]);
      await expect(ids({ state: 'running' })).resolves.toEqual([['run-b'], 1]);
      await expect(ids({ limit: 1, offset: 1 })).resolves.toEqual([['run-b'], 3]);
      await expect(ids({ environment: 'qa' })).resolves.toEqual([[], 0]);
    });
  });

  describe('Bad Path', function () {
    it.each<[string, Partial<RunRequest>, string]>([
      ['an unknown environment', { environment: 'qa' }, 'unknown environment "qa"'],
      ['an unknown scenario', { items: [{ scenario: 'nope', profile: 'load', rate: 5, durationSec: 60 }] }, 'unknown scenario "nope"'],
      ['an unknown profile', { items: [{ scenario: 'httpbin', profile: 'nope', rate: 5, durationSec: 60 }] }, 'unknown profile "nope"'],
      ['a missing target', { targets: {} }, 'no target URL for "httpbin"'],
      ['a target with credentials', { targets: { httpbin: 'http://user:pw@httpbin.test' } }, 'must not contain credentials'],
      ['a target with a query string', { targets: { httpbin: 'http://httpbin.test/?token=1' } }, 'must not have a query or fragment'],
      [
        'a host outside the allowlist',
        { targets: { httpbin: 'http://elsewhere.test' } },
        'target host "elsewhere.test" of httpbin is not allowed in dev',
      ],
      [
        'a peak over the rate cap',
        { items: [{ scenario: 'httpbin', profile: 'load', rate: 501, durationSec: 60 }] },
        'peak rate 501 req/s is over the dev limit of 500 req/s',
      ],
      [
        'more pods than the limit',
        { items: [{ scenario: 'httpbin', profile: 'load', rate: 450, durationSec: 60 }] },
        'the run needs 5 pods, over the limit of 3',
      ],
      ['production without confirmation', { environment: 'prod' }, 'prod is production: set confirmEnvironment to "prod"'],
      ['production with the wrong typed name', { environment: 'prod', confirmEnvironment: 'dev' }, 'prod is production'],
      ['an empty startedBy, which the API spec rejects', { startedBy: '' }, 'startedBy'],
      ['a rate the API spec rejects', { items: [{ scenario: 'httpbin', profile: 'load', rate: 0, durationSec: 60 }] }, 'rate'],
    ])('should refuse %s with 400, no Job and no rows', async function (_, overrides, message) {
      const response = await t.requestSender.createRun({ requestBody: runRequest(overrides) });

      expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect(response).toSatisfyApiSpec();
      expect((response.body as { message: string }).message).toContain(message);
      expect(t.kube.jobs.size).toBe(0);
      await expect(counts()).resolves.toEqual({ runs: 0, items: 0, locks: 0 });
    });

    const item = { scenario: 'httpbin', profile: 'load', rate: 5, durationSec: 60 };

    it.each<[string, Partial<RunRequest>]>([
      ['more than 20 items', { items: Array.from({ length: 21 }, () => item) }],
      ['more than 20 targets', { targets: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`s${i}`, 'http://httpbin.test'])) }],
      ['a target URL over 2048 characters', { targets: { httpbin: `http://httpbin.test/${'a'.repeat(2048)}` } }],
      ['a target that is not an http URL', { targets: { httpbin: 'httpbin.test' } }],
      ['a rate over 100000', { items: [{ ...item, rate: 100_001 }] }],
      ['a duration over a day', { items: [{ ...item, durationSec: 86_401 }] }],
      ['an environment name with upper case', { environment: 'Dev' }],
      ['a blank startedBy', { startedBy: '   ' }],
      ['a startedBy over 100 characters', { startedBy: 'a'.repeat(101) }],
      ['an error rate goal over 1', { overall: { errorRate: 1.5 } }],
      ['a zero latency goal', { items: [{ ...item, goals: { p95Ms: 0 } }] }],
    ])('should refuse %s with 400, no Job and no rows', async function (_, overrides) {
      const response = await t.requestSender.createRun({ requestBody: runRequest(overrides) });

      expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect(response).toSatisfyApiSpec();
      expect(t.kube.jobs.size).toBe(0);
      await expect(counts()).resolves.toEqual({ runs: 0, items: 0, locks: 0 });
    });

    it.each<[string, Record<string, unknown>]>([
      ['limit=0', { limit: 0 }],
      ['limit=101', { limit: 101 }],
      ['limit=abc', { limit: 'abc' }],
      ['offset=-1', { offset: -1 }],
    ])('should refuse %s when listing runs with 400', async function (_, queryParams) {
      const response = await t.requestSender.listRuns({ queryParams: queryParams });

      expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect(response).toSatisfyApiSpec();
    });

    it('should return 404 for an unknown run and 400 for an invalid run id', async function () {
      const missing = await t.requestSender.getRun({ pathParams: { runId: 'run-missing' } });

      expect(missing.status).toBe(httpStatusCodes.NOT_FOUND);
      expect(missing).toSatisfyApiSpec();
      expect(missing.body).toEqual({ message: 'run run-missing not found' });

      const invalid = await t.requestSender.getRun({ pathParams: { runId: 'Bad_Id' } });

      expect(invalid.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect(invalid).toSatisfyApiSpec();
    });

    it('should refuse an unknown state filter with 400', async function () {
      const response = await t.requestSender.listRuns({ queryParams: { state: 'done' as RunState } });

      expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect(response).toSatisfyApiSpec();
    });
  });

  describe('Sad Path', function () {
    it('should refuse a run on a target host in use with 409 naming the holding run, and create nothing', async function () {
      const holder = ((await t.requestSender.createRun({ requestBody: runRequest() })).body as Run).id;

      const response = await t.requestSender.createRun({ requestBody: runRequest({ targets: { httpbin: 'https://httpbin.test:9443/other' } }) });

      expect(response.status).toBe(httpStatusCodes.CONFLICT);
      expect(response).toSatisfyApiSpec();
      expect(response.body).toEqual({ message: `target host httpbin.test is in use by run ${holder}` });
      expect(t.kube.jobs.size).toBe(1);
      await expect(counts()).resolves.toEqual({ runs: 1, items: 1, locks: 1 });
    });

    it('should let exactly one of two concurrent runs on the same target host through', async function () {
      let pending: Promise<{ status: number }[]> | undefined;
      await prisma.$transaction(async (tx) => {
        // Holds both admissions before their lock insert, so they overlap however fast each one runs.
        await tx.$executeRawUnsafe('LOCK TABLE restless.target_locks IN EXCLUSIVE MODE');
        pending = Promise.all([
          t.requestSender.createRun({ requestBody: runRequest() }),
          t.requestSender.createRun({ requestBody: runRequest({ environment: 'prod', confirmEnvironment: 'prod' }) }),
        ]);
        await vi.waitFor(
          async () => {
            const [row] = await tx.$queryRaw<{ waiting: number }[]>`SELECT count(*)::int AS waiting FROM pg_locks WHERE NOT granted`;

            expect(row?.waiting).toBe(2);
          },
          { timeout: 4000, interval: 50 }
        );
      });
      const responses = (await pending) ?? [];

      expect(responses.map((r) => r.status).sort((a, b) => a - b)).toEqual([httpStatusCodes.CREATED, httpStatusCodes.CONFLICT]);
      expect(t.kube.jobs.size).toBe(1);
      await expect(counts()).resolves.toEqual({ runs: 1, items: 1, locks: 1 });
    });

    it('should refuse a run over the concurrent-run limit with 409, counting only active runs', async function () {
      await seedRun('run-a', 'dev', 'running', new Date());
      await seedRun('run-b', 'dev', 'starting', new Date());
      await seedRun('run-c', 'dev', 'finished', new Date());

      const response = await t.requestSender.createRun({ requestBody: runRequest() });

      expect(response.status).toBe(httpStatusCodes.CONFLICT);
      expect(response).toSatisfyApiSpec();
      expect(response.body).toEqual({ message: '2 runs are active; the limit is 2' });
      expect(t.kube.jobs.size).toBe(0);
      await expect(counts()).resolves.toEqual({ runs: 3, items: 0, locks: 0 });
    });

    it('should let exactly one of two concurrent runs on different hosts take the last concurrency slot', async function () {
      await seedRun('run-a', 'dev', 'running', new Date());
      let pending: Promise<{ status: number }[]> | undefined;
      await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('LOCK TABLE restless.target_locks IN EXCLUSIVE MODE');
        pending = Promise.all([
          t.requestSender.createRun({ requestBody: runRequest() }),
          t.requestSender.createRun({ requestBody: runRequest({ targets: { httpbin: 'http://other.test' } }) }),
        ]);
        await vi.waitFor(
          async () => {
            const [row] = await tx.$queryRaw<{ waiting: number }[]>`SELECT count(*)::int AS waiting FROM pg_locks WHERE NOT granted`;

            expect(row?.waiting).toBe(2);
          },
          { timeout: 4000, interval: 50 }
        );
      });
      const responses = (await pending) ?? [];

      expect(responses.map((r) => r.status).sort((a, b) => a - b)).toEqual([httpStatusCodes.CREATED, httpStatusCodes.CONFLICT]);
      expect(t.kube.jobs.size).toBe(1);
      await expect(counts()).resolves.toEqual({ runs: 2, items: 1, locks: 1 });
    });

    it('should leave no Job behind when Kubernetes stores it and then fails the create', async function () {
      const create = t.kube.createJob.bind(t.kube);
      vi.spyOn(t.kube, 'createJob').mockImplementation(async (job) => {
        await create(job);
        throw new Error('connection reset');
      });

      const response = await t.requestSender.createRun({ requestBody: runRequest() });

      expect(response.status).toBe(httpStatusCodes.BAD_GATEWAY);
      expect(t.kube.jobs.size).toBe(0);
      await expect(prisma.run.findFirst()).resolves.toMatchObject({ state: 'error', reason: 'job creation failed: connection reset' });
      await expect(prisma.targetLock.count()).resolves.toBe(0);
    });

    it('should record the run as error and release its lock when Kubernetes refuses the Job', async function () {
      t.kube.createError = new ApiException(403, 'Unknown API Status Code!', '{"kind":"Status","message":"jobs.batch is forbidden"}', {});

      const response = await t.requestSender.createRun({ requestBody: runRequest() });

      expect(response.status).toBe(httpStatusCodes.BAD_GATEWAY);
      expect(response).toSatisfyApiSpec();

      const [run] = await prisma.run.findMany();

      expect(run).toMatchObject({ state: 'error', reason: 'job creation failed: HTTP 403: jobs.batch is forbidden' });
      expect(run?.endedAt).toBeInstanceOf(Date);
      expect((response.body as { message: string }).message).toBe(`run ${run?.id}: job creation failed: HTTP 403: jobs.batch is forbidden`);
      await expect(prisma.targetLock.count()).resolves.toBe(0);

      t.kube.createError = undefined;

      expect((await t.requestSender.createRun({ requestBody: runRequest() })).status).toBe(httpStatusCodes.CREATED);
    });
  });

  describe('Sources', function () {
    let source: Server;
    let catalog: string;
    const area = JSON.stringify({
      type: 'Polygon',
      coordinates: [
        [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 1],
          [0, 0],
        ],
      ],
    });
    const recordsOf = (ids: string[]): object[] => ids.map((id) => ({ id, name: `ZONE_${id}`, service: 'standard', area }));
    let records = recordsOf(['a1', 'b2']);

    const sourceRun = (values?: Record<string, string[]>, targets?: Record<string, string>): RunRequest =>
      runRequest({
        items: [{ scenario: 'deliveries-api-writes', profile: 'load', rate: 5, durationSec: 60, ...(values ? { values } : {}) }],
        targets: targets ?? { 'deliveries-api-writes': 'http://httpbin.test:8080', 'zones-api': catalog },
      });

    beforeAll(async function () {
      source = createServer((_, res) => void res.end(JSON.stringify({ data: { zones: records } })));
      await new Promise<void>((resolve) => source.listen(0, '127.0.0.1', resolve));
      catalog = `http://127.0.0.1:${(source.address() as AddressInfo).port}`;
    });

    beforeEach(function () {
      records = recordsOf(['a1', 'b2']);
    });

    afterAll(async function () {
      await new Promise((resolve) => source.close(resolve));
    });

    it('should keep the picked ids on the item and the source target on the run, and return them', async function () {
      const response = await t.requestSender.createRun({ requestBody: sourceRun({ zone: ['a1'] }) });

      expect(response.status).toBe(httpStatusCodes.CREATED);
      expect(response).toSatisfyApiSpec();

      const run = response.body as Run;

      expect(run.items[0]?.values).toEqual({ zone: ['a1'] });
      expect(run.targets['zones-api']).toBe(`${catalog}/`);

      const got = await t.requestSender.getRun({ pathParams: { runId: run.id } });

      expect((got.body as Run).items[0]?.values).toEqual({ zone: ['a1'] });
      await expect(prisma.targetLock.findMany({ select: { target: true } })).resolves.toEqual([{ target: 'httpbin.test' }]);
    });

    it('should hand the sources to the pods in a ConfigMap owned by the Job, created before the Job starts', async function () {
      const response = await t.requestSender.createRun({ requestBody: sourceRun({ zone: ['a1'] }) });
      const run = response.body as Run;
      const name = `restless-${run.id}`;
      const job = t.kube.jobs.get(name);
      const configMap = t.kube.configMaps.get(name);

      expect(configMap?.metadata?.ownerReferences).toEqual([{ apiVersion: 'batch/v1', kind: 'Job', name, uid: job?.metadata?.uid }]);

      const file = JSON.parse(gunzipSync(Buffer.from(configMap?.binaryData?.['sources.json.gz'] ?? '', 'base64')).toString('utf8')) as Record<
        string,
        { items: { id: string }[]; stats: unknown }
      >;

      expect(file['deliveries-api-writes/zones']?.items.map((i) => i.id)).toEqual(['a1', 'b2']);
      expect(file['deliveries-api-writes/zones']?.stats).toEqual({ items: 2, dropped: 0 });
      expect(job?.spec?.template.spec?.volumes).toContainEqual({ name: 'run', configMap: { name } });
      expect(job?.spec?.template.spec?.containers[0]?.volumeMounts).toContainEqual({ name: 'run', mountPath: '/restless/run', readOnly: true });
    });

    it('should delete the Job, end the run as error and answer 502 when the sources ConfigMap cannot be created', async function () {
      vi.spyOn(t.kube, 'createConfigMap').mockRejectedValueOnce(
        new ApiException(403, 'x', '{"kind":"Status","message":"configmaps is forbidden"}', {})
      );

      const response = await t.requestSender.createRun({ requestBody: sourceRun() });

      expect(response.status).toBe(httpStatusCodes.BAD_GATEWAY);
      expect((response.body as { message: string }).message).toContain('HTTP 403: configmaps is forbidden');
      expect(t.kube.jobs.size).toBe(0);
      await expect(prisma.run.findFirst()).resolves.toMatchObject({ state: 'error' });
      await expect(prisma.targetLock.count()).resolves.toBe(0);
    });

    it('should create no ConfigMap and mount nothing for a scenario without sources', async function () {
      const response = await t.requestSender.createRun({ requestBody: runRequest() });

      expect(response.status).toBe(httpStatusCodes.CREATED);
      expect(t.kube.configMaps.size).toBe(0);
      expect(t.kube.jobs.get(`restless-${(response.body as Run).id}`)?.spec?.template.spec?.volumes).toEqual([{ name: 'results', emptyDir: {} }]);
    });

    it('should refuse with 400 and start nothing when the sources are too big to hand to the pods', async function () {
      records = recordsOf(['a1']).map((r) => ({ ...r, service: randomBytes(1_500_000).toString('base64') }));

      const response = await t.requestSender.createRun({ requestBody: sourceRun() });

      expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect((response.body as { message: string }).message).toMatch(
        /^sources of deliveries-api-writes\/zones are \d+ bytes compressed, over 1000000; narrow the source query \(its page size\)$/
      );
      await expect(counts()).resolves.toEqual({ runs: 0, items: 0, locks: 0 });
    });

    it('should replace a picked item that is gone when restarting', async function () {
      const first = (await t.requestSender.createRun({ requestBody: sourceRun({ zone: ['a1'] }) })).body as Run;
      records = recordsOf(['b2', 'c3']);

      const restarted = await t.requestSender.restartRun({ pathParams: { runId: first.id }, requestBody: { rates: [5] } });

      expect(restarted.status).toBe(httpStatusCodes.CREATED);
      expect((restarted.body as Run).items[0]?.values).toEqual({ zone: ['b2'] });

      const next = restarted.body as Run;

      expect(
        JSON.parse(
          t.kube.jobs.get(`restless-${next.id}`)?.spec?.template.spec?.containers[0]?.env?.find((e) => e.name === 'RESTLESS_RUN')?.value ?? '{}'
        )
      ).toMatchObject({
        items: [{ values: { zone: ['b2'] } }],
      });
    });

    it('should fail a restart with 400 when a picked item is gone and no other item is left', async function () {
      const first = (await t.requestSender.createRun({ requestBody: sourceRun({ zone: ['a1', 'b2'] }) })).body as Run;
      records = recordsOf(['a1']);

      const none = await t.requestSender.restartRun({ pathParams: { runId: first.id }, requestBody: { rates: [5] } });

      expect(none.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect((none.body as { message: string }).message).toContain(
        'items[0]: values.zone: the source "zones" no longer lists b2 and has no other usable item'
      );
      await expect(prisma.run.findUnique({ where: { id: first.id } })).resolves.toMatchObject({ state: 'starting' });
    });

    it('should leave values out of an item that picked nothing', async function () {
      const response = await t.requestSender.createRun({ requestBody: sourceRun() });

      expect((response.body as Run).items[0]).not.toHaveProperty('values');
    });

    it.each<[string, Record<string, string[]>, string]>([
      ['a picked id the source no longer lists', { zone: ['a1', 'gone'] }, 'items[0]: param "zone": the source "zones" no longer lists gone'],
      ['a values key that is not a source param', { stops: ['1'] }, 'items[0]: values.stops: not a source param'],
    ])('should refuse %s with 400, no Job and no rows', async function (_, values, message) {
      const response = await t.requestSender.createRun({ requestBody: sourceRun(values) });

      expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect((response.body as { message: string }).message).toContain(message);
      expect(t.kube.jobs.size).toBe(0);
      await expect(counts()).resolves.toEqual({ runs: 0, items: 0, locks: 0 });
    });

    it('should refuse a source target that is missing or not allowed', async function () {
      const missing = await t.requestSender.createRun({ requestBody: sourceRun(undefined, { 'deliveries-api-writes': 'http://httpbin.test:8080' }) });
      const elsewhere = await t.requestSender.createRun({
        requestBody: sourceRun(undefined, { 'deliveries-api-writes': 'http://httpbin.test:8080', 'zones-api': 'http://elsewhere.test' }),
      });

      expect((missing.body as { message: string }).message).toContain('items[0]: source "zones": no target URL for "zones-api"');
      expect((elsewhere.body as { message: string }).message).toContain('target host "elsewhere.test" of zones-api is not allowed in dev');
      await expect(counts()).resolves.toEqual({ runs: 0, items: 0, locks: 0 });
    });

    it('should answer 502 with the reason, and start nothing, when the source cannot be read', async function () {
      const response = await t.requestSender.createRun({
        requestBody: sourceRun({ zone: ['a1'] }, { 'deliveries-api-writes': 'http://httpbin.test:8080', 'zones-api': 'http://127.0.0.1:1' }),
      });

      expect(response.status).toBe(httpStatusCodes.BAD_GATEWAY);
      expect((response.body as { message: string }).message).toContain('source "zones" cannot be read');
      await expect(counts()).resolves.toEqual({ runs: 0, items: 0, locks: 0 });
    });
  });
});
