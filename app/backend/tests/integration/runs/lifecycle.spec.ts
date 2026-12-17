import { describe, beforeAll, beforeEach, afterAll, afterEach, it, expect, vi } from 'vitest';
import httpStatusCodes from 'http-status-codes';
import type { V1Job } from '@kubernetes/client-node';
import type { components } from '@openapi';
import { SERVICES } from '@common/constants';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import { RunManager } from '@src/runs/models/runManager';
import { Collector } from '@src/results/models/collector';
import type { RunWatcher } from '@src/runs/models/runWatcher';
import { jobPod } from '@tests/helpers/fakeKubeClient';
import { createTestApp, resetDb, testPrisma, type TestApp } from '@tests/helpers/testApp';

type RunRequest = components['schemas']['runRequest'];
type Run = components['schemas']['run'];

const MINUTES_AGO = (minutes: number): Date => new Date(Date.now() - minutes * 60_000);

const runRequest = (overrides: Partial<RunRequest> = {}): RunRequest => ({
  environment: 'dev',
  items: [{ scenario: 'httpbin', profile: 'load', rate: 50, durationSec: 60 }],
  targets: { httpbin: 'http://httpbin.test:8080' },
  startedBy: 'integration test',
  ...overrides,
});

describe('run lifecycle', function () {
  let prisma: PrismaClient;
  let t: TestApp;
  let watcher: RunWatcher;

  const start = async (overrides: Partial<RunRequest> = {}): Promise<Run> => {
    const response = await t.requestSender.createRun({ requestBody: runRequest(overrides) });

    expect(response.status).toBe(httpStatusCodes.CREATED);

    return response.body as Run;
  };
  const manager = (): RunManager => t.container.resolve(RunManager);
  const job = (runId: string): V1Job => t.kube.jobs.get(`restless-${runId}`) as V1Job;
  const finish = (runId: string, type: 'Complete' | 'Failed', reason?: string): void => {
    job(runId).status = { startTime: MINUTES_AGO(1), conditions: [{ type, status: 'True', reason }] };
  };
  const row = async (id: string): Promise<Run> => (await t.requestSender.getRun({ pathParams: { runId: id } })).body as Run;
  const endDirectly = async (id: string, state: 'finished' | 'aborted' | 'error'): Promise<void> => {
    await prisma.$transaction([prisma.run.update({ where: { id }, data: { state } }), prisma.targetLock.deleteMany({ where: { runId: id } })]);
  };
  const locks = async (): Promise<{ target: string; runId: string }[]> => prisma.targetLock.findMany({ select: { target: true, runId: true } });
  // Past the wait for missing uploads.
  const collectLate = async (): Promise<void> => t.container.resolve(Collector).collectRuns(new Date(Date.now() + 60_000));

  beforeAll(function () {
    prisma = testPrisma();
  });

  beforeEach(async function () {
    await resetDb(prisma);
    t = await createTestApp(prisma);
    watcher = t.container.resolve<RunWatcher>(SERVICES.WATCHER);
  });

  afterEach(async function () {
    await watcher.stop();
    vi.restoreAllMocks();
  });

  afterAll(async function () {
    await prisma.$disconnect();
  });

  describe('watcher', function () {
    it('should move a run to running, then to collecting with its exit codes, keeping its lock', async function () {
      const run = await start();
      t.kube.pods.push(jobPod(run.id, 0, 'Running'));

      await watcher.watch();

      await expect(row(run.id)).resolves.toMatchObject({ state: 'running', startedAt: expect.any(String) as string });
      await expect(locks()).resolves.toHaveLength(1);

      t.kube.pods.splice(0, 1, jobPod(run.id, 0, 'Succeeded', { exitCode: 0 }));
      finish(run.id, 'Complete');
      await watcher.watch();

      await expect(row(run.id)).resolves.toMatchObject({ state: 'collecting', reason: null, exitCodes: [0], endedAt: null });
      await expect(locks()).resolves.toHaveLength(1);
      expect(t.kube.jobs.has(`restless-${run.id}`)).toBe(true);
    });

    it('should record the pods the kernel killed for memory, and name the first in the reason with its own limit', async function () {
      const run = await start();
      t.kube.pods.push(jobPod(run.id, 0, 'Failed', { exitCode: 137, terminatedReason: 'OOMKilled', memoryLimit: '384Mi' }));
      finish(run.id, 'Failed', 'BackoffLimitExceeded');

      await watcher.watch();

      await expect(row(run.id)).resolves.toMatchObject({ state: 'collecting', oomKilledPods: [0] });

      await collectLate();

      await expect(row(run.id)).resolves.toMatchObject({ state: 'error', reason: 'pod 0 ran out of memory (limit 384Mi)', oomKilledPods: [0] });
    });

    it('should end a run whose image cannot be pulled as error, delete its Job and release its lock', async function () {
      const run = await start();
      t.kube.pods.push(jobPod(run.id, 0, 'Pending', { waitingReason: 'ImagePullBackOff' }, MINUTES_AGO(60)));

      await watcher.watch();

      await expect(row(run.id)).resolves.toMatchObject({ state: 'error', reason: 'pod 0 cannot start: ImagePullBackOff', startedAt: null });
      expect(t.kube.deleted).toEqual([{ name: `restless-${run.id}`, gracePeriodSeconds: 60 }]);
      await expect(locks()).resolves.toEqual([]);
    });

    it('should reconcile on start: finish a run whose Job ended while the backend was down', async function () {
      const run = await start();
      t.kube.pods.push(jobPod(run.id, 0, 'Failed', { exitCode: 107 }));
      finish(run.id, 'Failed', 'BackoffLimitExceeded');
      await prisma.runPod.create({ data: { runId: run.id, pod: 0, exitCode: 107 } });

      watcher.start();

      await vi.waitFor(async () => expect((await row(run.id)).state).toBe('error'));

      await expect(row(run.id)).resolves.toMatchObject({ reason: 'pod 0 exited with code 107', exitCodes: [107] });
      await expect(locks()).resolves.toEqual([]);
    });

    it('should end a run whose pod 0 reported a failed setup as error, delete its Job and drop the setup row', async function () {
      const run = await start();
      t.kube.pods.push(jobPod(run.id, 0, 'Running'));
      await prisma.runSetup.create({ data: { runId: run.id, error: 'cannot create the test user' } });

      await watcher.watch();

      await expect(row(run.id)).resolves.toMatchObject({ state: 'error', reason: 'setup failed in pod 0: cannot create the test user' });
      expect(t.kube.deleted).toEqual([{ name: `restless-${run.id}`, gracePeriodSeconds: 60 }]);
      await expect(locks()).resolves.toEqual([]);
      await expect(prisma.runSetup.count()).resolves.toBe(0);
    });

    it('should keep the setup data of a run that is still active', async function () {
      const run = await start();
      t.kube.pods.push(jobPod(run.id, 0, 'Running'));
      await prisma.runSetup.create({ data: { runId: run.id, data: { marker: 'm' } } });

      await watcher.watch();

      await expect(row(run.id)).resolves.toMatchObject({ state: 'running' });
      await expect(prisma.runSetup.count()).resolves.toBe(1);
    });
  });

  describe('sweep', function () {
    it('should end a starting run with no Job past the grace period as error, and keep a newer one', async function () {
      const old = await start();
      const fresh = await start({ targets: { httpbin: 'http://other.test' } });
      t.kube.jobs.clear();
      await prisma.run.update({ where: { id: old.id }, data: { createdAt: MINUTES_AGO(10) } });

      await watcher.sweep();

      await expect(row(old.id)).resolves.toMatchObject({ state: 'error', reason: 'no Job was created' });
      await expect(row(fresh.id)).resolves.toMatchObject({ state: 'starting' });
      await expect(locks()).resolves.toEqual([{ target: 'other.test', runId: fresh.id }]);
    });

    it('should end a running run whose Job is gone as error, release its lock and drop its setup data', async function () {
      const run = await start();
      await prisma.run.update({ where: { id: run.id }, data: { state: 'running' } });
      await prisma.runSetup.create({ data: { runId: run.id, data: 1 } });
      t.kube.jobs.clear();

      await watcher.sweep();

      await expect(row(run.id)).resolves.toMatchObject({ state: 'error', reason: 'the Job is gone' });
      await expect(locks()).resolves.toEqual([]);
      await expect(prisma.runSetup.count()).resolves.toBe(0);
    });

    it('should delete unfinished Jobs of ended or unknown runs, and keep finished ones for their TTL', async function () {
      const active = await start();
      const ended = await start({ targets: { httpbin: 'http://other.test' } });
      await endDirectly(ended.id, 'error');
      const finished = await start({ targets: { httpbin: 'http://other.test' } });
      await endDirectly(finished.id, 'finished');
      finish(finished.id, 'Complete');
      await t.kube.createJob({ metadata: { name: 'restless-unknown', labels: { 'restless/run-id': 'unknown' } } });

      await watcher.sweep();

      expect(t.kube.deleted.map((d) => d.name).sort()).toEqual([`restless-${ended.id}`, 'restless-unknown'].sort((a, b) => a.localeCompare(b)));
      expect(t.kube.jobs.has(`restless-${active.id}`)).toBe(true);
      expect(t.kube.jobs.has(`restless-${finished.id}`)).toBe(true);
    });
  });

  describe('stop', function () {
    it('should delete the Job, keep the lock until the pods are gone, then end the run as aborted by the user', async function () {
      const run = await start();
      t.kube.pods.push(jobPod(run.id, 0, 'Running'));
      await watcher.watch();

      const response = await t.requestSender.stopRun({ pathParams: { runId: run.id } });

      expect(response.status).toBe(httpStatusCodes.ACCEPTED);
      expect(response).toSatisfyApiSpec();
      expect(response.body).toMatchObject({ state: 'running', stopRequestedAt: expect.any(String) as string });
      expect(t.kube.deleted).toEqual([{ name: `restless-${run.id}`, gracePeriodSeconds: 60 }]);
      await expect(locks()).resolves.toHaveLength(1);

      await watcher.watch();

      await expect(row(run.id)).resolves.toMatchObject({ state: 'collecting' });
      await expect(locks()).resolves.toHaveLength(1);

      await collectLate();

      await expect(row(run.id)).resolves.toMatchObject({ state: 'aborted', reason: 'stopped by user', endedAt: expect.any(String) as string });
      await expect(locks()).resolves.toEqual([]);
    });

    it('should refuse to stop or restart a run that is collecting its results', async function () {
      const run = await start();
      await prisma.run.update({ where: { id: run.id }, data: { state: 'collecting' } });

      const stop = await t.requestSender.stopRun({ pathParams: { runId: run.id } });
      const restart = await t.requestSender.restartRun({ pathParams: { runId: run.id }, requestBody: { rates: [60] } });

      expect(stop.status).toBe(httpStatusCodes.CONFLICT);
      expect(stop.body).toEqual({ message: `run ${run.id} is collecting its results` });
      expect(restart.status).toBe(httpStatusCodes.CONFLICT);
      expect(restart.body).toEqual({ message: `run ${run.id} is collecting its results` });
    });

    it('should accept the stop when the delete fails, and delete the Job on the next tick', async function () {
      const run = await start();
      vi.spyOn(t.kube, 'deleteJob').mockRejectedValueOnce(new Error('kubernetes down'));

      expect((await t.requestSender.stopRun({ pathParams: { runId: run.id } })).status).toBe(httpStatusCodes.ACCEPTED);
      expect(t.kube.jobs.size).toBe(1);

      await watcher.watch();
      await watcher.watch();
      await collectLate();

      expect(t.kube.jobs.size).toBe(0);
      await expect(row(run.id)).resolves.toMatchObject({ state: 'aborted', reason: 'stopped by user' });
    });

    it('should delete a Job created after a stop ended its run', async function () {
      const createJob = t.kube.createJob.bind(t.kube);
      vi.spyOn(t.kube, 'createJob').mockImplementation(async (body) => {
        await prisma.run.updateMany({ data: { state: 'aborted', reason: 'stopped by user' } });
        return createJob(body);
      });

      const run = await start();

      expect(run.state).toBe('aborted');
      expect(t.kube.jobs.size).toBe(0);
    });

    it('should keep the first stop time when a run is stopped twice', async function () {
      const run = await start();
      t.kube.pods.push(jobPod(run.id, 0, 'Running'));
      const first = (await t.requestSender.stopRun({ pathParams: { runId: run.id } })).body as Run;

      const second = await t.requestSender.stopRun({ pathParams: { runId: run.id } });

      expect(second.status).toBe(httpStatusCodes.ACCEPTED);
      expect((second.body as Run).stopRequestedAt).toBe(first.stopRequestedAt);
    });

    it('should delete a Job created after a stop arrived, and end the run as aborted on the next tick', async function () {
      const createJob = t.kube.createJob.bind(t.kube);
      vi.spyOn(t.kube, 'createJob').mockImplementation(async (body) => {
        await prisma.run.updateMany({ data: { stopRequestedAt: new Date() } });
        return createJob(body);
      });

      const run = await start();

      expect(run.state).toBe('starting');
      expect(t.kube.jobs.size).toBe(0);

      await watcher.watch();

      await expect(row(run.id)).resolves.toMatchObject({ state: 'aborted', reason: 'stopped by user' });
      await expect(locks()).resolves.toEqual([]);
    });

    it('should answer 404 for an unknown run, 409 for an ended run and 400 for an invalid id', async function () {
      const run = await start();
      await endDirectly(run.id, 'finished');

      const unknown = await t.requestSender.stopRun({ pathParams: { runId: 'no-such-run' } });
      const ended = await t.requestSender.stopRun({ pathParams: { runId: run.id } });
      const invalid = await t.requestSender.stopRun({ pathParams: { runId: 'Not_A_Run' } });

      expect(unknown.status).toBe(httpStatusCodes.NOT_FOUND);
      expect(ended.status).toBe(httpStatusCodes.CONFLICT);
      expect(ended.body).toEqual({ message: `run ${run.id} has already ended as finished` });
      expect(invalid.status).toBe(httpStatusCodes.BAD_REQUEST);

      for (const response of [unknown, ended, invalid]) expect(response).toSatisfyApiSpec();

      expect(t.kube.deleted).toEqual([]);
    });
  });

  describe('stop at the breakpoint', function () {
    const REASON = 'breakpoint: p95Ms broke at about 480 req/s';
    const BREAKING = { item: 0, rate: 480.4 };

    it('should record the stop and its reason, delete the Job, and keep the reason through collecting', async function () {
      const run = await start();
      t.kube.pods.push(jobPod(run.id, 0, 'Running'));
      await watcher.watch();

      await expect(manager().stopAtBreakpoint(run.id, REASON, BREAKING)).resolves.toBe(true);

      await expect(row(run.id)).resolves.toMatchObject({
        state: 'running',
        reason: REASON,
        stopRequestedAt: expect.any(String) as string,
        breakpointStoppedAt: expect.any(String) as string,
      });
      expect(t.kube.deleted).toEqual([{ name: `restless-${run.id}`, gracePeriodSeconds: 60 }]);
      await expect(prisma.runItem.findFirst({ where: { runId: run.id, position: 0 } })).resolves.toMatchObject({ breakpointRate: 480.4 });

      await watcher.watch();

      await expect(row(run.id)).resolves.toMatchObject({ state: 'collecting', reason: REASON });
    });

    it('should keep the breakpoint reason when the Job passes its deadline before the pods are gone', async function () {
      const run = await start();
      t.kube.pods.push(jobPod(run.id, 0, 'Running'));
      await watcher.watch();
      await prisma.run.update({ where: { id: run.id }, data: { stopRequestedAt: new Date(), breakpointStoppedAt: new Date(), reason: REASON } });
      t.kube.pods.splice(0, 1, jobPod(run.id, 0, 'Failed', { exitCode: 105 }));
      finish(run.id, 'Failed', 'DeadlineExceeded');

      await watcher.watch();

      await expect(row(run.id)).resolves.toMatchObject({ state: 'collecting', reason: REASON });
    });

    it('should leave a run the user already stopped as it is', async function () {
      const run = await start();
      await t.requestSender.stopRun({ pathParams: { runId: run.id } });

      await expect(manager().stopAtBreakpoint(run.id, REASON, BREAKING)).resolves.toBe(false);

      await expect(row(run.id)).resolves.toMatchObject({ reason: null, breakpointStoppedAt: null });
    });

    it('should not stop a run that has ended, nor stop one twice', async function () {
      const ended = await start();
      await endDirectly(ended.id, 'aborted');
      const run = await start({ targets: { httpbin: 'http://other.test:8080' } });

      await expect(manager().stopAtBreakpoint(ended.id, REASON, BREAKING)).resolves.toBe(false);
      await expect(manager().stopAtBreakpoint(run.id, REASON, BREAKING)).resolves.toBe(true);
      await expect(manager().stopAtBreakpoint(run.id, 'again', { item: 0, rate: 1 })).resolves.toBe(false);

      await expect(row(run.id)).resolves.toMatchObject({ reason: REASON });
    });
  });

  describe('restart', function () {
    it('should hand the lock to a new run with the new rate in one step, drop the old setup data, and replace the Job', async function () {
      const old = await start();
      await prisma.runSetup.create({ data: { runId: old.id, data: 1 } });

      const response = await t.requestSender.restartRun({ pathParams: { runId: old.id }, requestBody: { rates: [80] } });

      expect(response.status).toBe(httpStatusCodes.CREATED);
      expect(response).toSatisfyApiSpec();

      const next = response.body as Run;

      expect(next).toMatchObject({ state: 'starting', restartedFrom: old.id, startedBy: 'integration test', peakRate: 80 });
      expect(next.items).toEqual([{ scenario: 'httpbin', profile: 'load', rate: 80, durationSec: 60 }]);
      await expect(row(old.id)).resolves.toMatchObject({
        state: 'aborted',
        reason: 'stopped by user',
        stopRequestedAt: expect.any(String) as string,
      });
      await expect(locks()).resolves.toEqual([{ target: 'httpbin.test', runId: next.id }]);
      await expect(prisma.runSetup.count()).resolves.toBe(0);
      expect(t.kube.deleted.map((d) => d.name)).toEqual([`restless-${old.id}`]);
      expect([...t.kube.jobs.keys()]).toEqual([`restless-${next.id}`]);

      const blocked = await t.requestSender.createRun({ requestBody: runRequest() });

      expect(blocked.status).toBe(httpStatusCodes.CONFLICT);
    });

    it('should leave the old run untouched when the new rates are refused', async function () {
      const old = await start();

      const wrongCount = await t.requestSender.restartRun({ pathParams: { runId: old.id }, requestBody: { rates: [10, 10] } });
      const overCap = await t.requestSender.restartRun({ pathParams: { runId: old.id }, requestBody: { rates: [400] } });

      expect(wrongCount.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect(wrongCount.body).toEqual({ message: `rates must have 1 entries, one per item of run ${old.id}` });
      expect(overCap.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect(overCap).toSatisfyApiSpec();
      await expect(row(old.id)).resolves.toMatchObject({ state: 'starting', stopRequestedAt: null });
      await expect(locks()).resolves.toEqual([{ target: 'httpbin.test', runId: old.id }]);
      expect(t.kube.deleted).toEqual([]);
    });

    it('should let only one of two concurrent restarts of the same run through', async function () {
      const old = await start();

      const responses = await Promise.all([
        t.requestSender.restartRun({ pathParams: { runId: old.id }, requestBody: { rates: [80] } }),
        t.requestSender.restartRun({ pathParams: { runId: old.id }, requestBody: { rates: [90] } }),
      ]);

      expect(responses.map((r) => r.status).sort((a, b) => a - b)).toEqual([httpStatusCodes.CREATED, httpStatusCodes.CONFLICT]);
      await expect(prisma.run.count({ where: { restartedFrom: old.id } })).resolves.toBe(1);
      await expect(locks()).resolves.toHaveLength(1);
      expect(t.kube.jobs.size).toBe(1);
    });

    it('should leave the old run, its locks and its Job untouched when admission refuses the restart', async function () {
      const old = await start();
      const other = await start({ targets: { httpbin: 'http://other.test' } });
      const now = new Date();
      await prisma.run.create({
        data: {
          id: 'extra',
          environment: 'dev',
          state: 'running',
          startedBy: 'test',
          image: 'img',
          pods: 1,
          peakRate: 1,
          targets: {},
          safety: {},
          createdAt: now,
        },
      });

      const response = await t.requestSender.restartRun({ pathParams: { runId: old.id }, requestBody: { rates: [80] } });

      expect(response.status).toBe(httpStatusCodes.CONFLICT);
      await expect(row(old.id)).resolves.toMatchObject({ state: 'starting', stopRequestedAt: null });
      await expect(locks()).resolves.toHaveLength(2);
      expect([...t.kube.jobs.keys()].sort((a, b) => a.localeCompare(b))).toEqual(
        [`restless-${old.id}`, `restless-${other.id}`].sort((a, b) => a.localeCompare(b))
      );
      expect(t.kube.deleted).toEqual([]);
    });

    it('should ask for the production confirmation again', async function () {
      const old = await start({
        environment: 'prod',
        confirmEnvironment: 'prod',
        items: [{ scenario: 'httpbin', profile: 'smoke', rate: 2, durationSec: 30 }],
      });

      const unconfirmed = await t.requestSender.restartRun({ pathParams: { runId: old.id }, requestBody: { rates: [1] } });
      const confirmed = await t.requestSender.restartRun({ pathParams: { runId: old.id }, requestBody: { rates: [1], confirmEnvironment: 'prod' } });

      expect(unconfirmed.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect(confirmed.status).toBe(httpStatusCodes.CREATED);
    });

    it('should record the new run as error and keep the old one aborted when Kubernetes refuses the new Job', async function () {
      const old = await start();
      t.kube.createError = new Error('quota exceeded');

      const response = await t.requestSender.restartRun({ pathParams: { runId: old.id }, requestBody: { rates: [80] } });

      expect(response.status).toBe(httpStatusCodes.BAD_GATEWAY);
      expect(response).toSatisfyApiSpec();
      await expect(row(old.id)).resolves.toMatchObject({ state: 'aborted' });
      expect((await prisma.run.findMany({ where: { restartedFrom: old.id } })).map((r) => r.state)).toEqual(['error']);
      await expect(locks()).resolves.toEqual([]);
    });

    it('should answer 404 for an unknown run and 409 for an ended run', async function () {
      const run = await start();
      await endDirectly(run.id, 'aborted');

      const unknown = await t.requestSender.restartRun({ pathParams: { runId: 'no-such-run' }, requestBody: { rates: [10] } });
      const ended = await t.requestSender.restartRun({ pathParams: { runId: run.id }, requestBody: { rates: [10] } });

      expect(unknown.status).toBe(httpStatusCodes.NOT_FOUND);
      expect(ended.status).toBe(httpStatusCodes.CONFLICT);
      expect(unknown).toSatisfyApiSpec();
      expect(ended).toSatisfyApiSpec();
    });
  });
});
