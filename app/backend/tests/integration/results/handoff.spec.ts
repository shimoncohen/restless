import { describe, beforeAll, beforeEach, afterAll, it, expect } from 'vitest';
import httpStatusCodes from 'http-status-codes';
import request from 'supertest';
import type { components } from '@openapi';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import { createTestApp, resetDb, testPrisma, type TestApp } from '@tests/helpers/testApp';

type Run = components['schemas']['run'];

const MB = 1024 * 1024;

describe('setup handoff', function () {
  let prisma: PrismaClient;
  let t: TestApp;
  let run: Run;
  let token: string;

  const post = (pod: number, route: string, body: object, auth = `Bearer ${token}`): request.Test =>
    request(t.app).post(`/runs/${run.id}/pods/${pod}/${route}`).set('authorization', auth).send(body);
  const get = (pod: number, route: string, auth = `Bearer ${token}`): request.Test =>
    request(t.app).get(`/runs/${run.id}/pods/${pod}/${route}`).set('authorization', auth);

  beforeAll(function () {
    prisma = testPrisma();
  });

  beforeEach(async function () {
    await resetDb(prisma);
    t = await createTestApp(prisma);
    run = (
      await t.requestSender.createRun({
        requestBody: {
          environment: 'dev',
          items: [{ scenario: 'httpbin-get', profile: 'load', rate: 150, durationSec: 60 }],
          targets: { 'httpbin-get': 'http://httpbin.test' },
          startedBy: 'handoff test',
        },
      })
    ).body as Run;

    token = t.kube.secrets.get(`restless-${run.id}`)?.stringData?.token ?? '';
  });

  afterAll(async function () {
    await prisma.$disconnect();
  });

  describe('Happy Path', function () {
    it("should hand pod 0's setup data to the other pods, answering 202 until it is there", async function () {
      expect((await get(1, 'setup')).status).toBe(httpStatusCodes.ACCEPTED);

      expect((await post(0, 'setup', { data: { marker: 'restless-x', ids: [1, 2] } })).status).toBe(httpStatusCodes.NO_CONTENT);

      const response = await get(1, 'setup');

      expect(response.status).toBe(httpStatusCodes.OK);
      expect(response.body).toEqual({ data: { marker: 'restless-x', ids: [1, 2] } });
    });

    it('should hand over a setup that returned nothing as null data', async function () {
      expect((await post(0, 'setup', {})).status).toBe(httpStatusCodes.NO_CONTENT);

      const response = await get(1, 'setup');

      expect(response.status).toBe(httpStatusCodes.OK);
      expect(response.body).toEqual({ data: null });
    });

    it("should answer the other pods 409 with pod 0's setup error, cut to 1000 characters", async function () {
      expect((await post(0, 'setup', { error: 'x'.repeat(1500) })).status).toBe(httpStatusCodes.NO_CONTENT);

      const response = await get(1, 'setup');

      expect(response.status).toBe(httpStatusCodes.CONFLICT);
      expect(response.body).toEqual({ error: 'x'.repeat(1000) });
    });

    it('should record each pod once as load done, and tell pod 0 which pods are done and whether a stop was requested', async function () {
      expect((await get(0, 'load-done')).body).toEqual({ done: [], stopping: false });

      expect((await post(1, 'load-done', {})).status).toBe(httpStatusCodes.NO_CONTENT);
      expect((await post(1, 'load-done', {})).status).toBe(httpStatusCodes.NO_CONTENT);
      expect((await post(0, 'load-done', {})).status).toBe(httpStatusCodes.NO_CONTENT);

      const first = await get(0, 'load-done');

      expect(first.status).toBe(httpStatusCodes.OK);
      expect(first.body).toEqual({ done: [0, 1], stopping: false });
      await expect(prisma.runPodLoadDone.count()).resolves.toBe(2);

      await prisma.run.update({ where: { id: run.id }, data: { stopRequestedAt: new Date() } });

      expect((await get(0, 'load-done')).body).toEqual({ done: [0, 1], stopping: true });
    });

    it('should store the teardown outcome with the run, its message cut to 1000 characters', async function () {
      expect((await post(0, 'teardown', { ok: false, error: 'y'.repeat(1500) })).status).toBe(httpStatusCodes.NO_CONTENT);

      const failed = await prisma.run.findUniqueOrThrow({ where: { id: run.id } });

      expect(failed.teardownStatus).toBe('failed');
      expect(failed.teardownMessage).toBe('y'.repeat(1000));
      expect(failed.teardownReportedAt).toBeInstanceOf(Date);

      expect((await post(0, 'teardown', { ok: true })).status).toBe(httpStatusCodes.NO_CONTENT);

      const ok = await prisma.run.findUniqueOrThrow({ where: { id: run.id } });

      expect([ok.teardownStatus, ok.teardownMessage]).toEqual(['ok', null]);
    });

    it('should accept the teardown outcome while the run is collecting', async function () {
      await prisma.run.update({ where: { id: run.id }, data: { state: 'collecting' } });

      expect((await post(0, 'teardown', { ok: true })).status).toBe(httpStatusCodes.NO_CONTENT);
    });
  });

  describe('Bad Path', function () {
    it('should refuse a second setup from pod 0 with 409 and keep the first', async function () {
      await post(0, 'setup', { data: 1 });

      expect((await post(0, 'setup', { data: 2 })).status).toBe(httpStatusCodes.CONFLICT);
      expect((await get(1, 'setup')).body).toEqual({ data: 1 });
    });

    it('should refuse setup data over 1 MB with 413', async function () {
      expect((await post(0, 'setup', { data: 'x'.repeat(MB) })).status).toBe(httpStatusCodes.REQUEST_TOO_LONG);
      await expect(prisma.runSetup.count()).resolves.toBe(0);
    });

    it.each([
      ['POST setup', async (): Promise<request.Response> => post(1, 'setup', { data: 1 })],
      ['GET load-done', async (): Promise<request.Response> => get(1, 'load-done')],
      ['POST teardown', async (): Promise<request.Response> => post(1, 'teardown', { ok: true })],
    ])('should refuse %s from a pod other than 0 with 400', async function (_name, send) {
      const response = await send();

      expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect(response.body).toEqual({ message: 'only pod 0 runs setup and teardown' });
    });

    it('should refuse a pod index the run does not have with 400', async function () {
      expect((await post(2, 'load-done', {})).status).toBe(httpStatusCodes.BAD_REQUEST);
    });

    it.each(['setup/', 'Setup', 'SETUP/', 'load-done/', 'Teardown'])(
      'should refuse GET /runs/{id}/pods/0/%s without a token with 401, as the exact path',
      async function (route) {
        expect((await request(t.app).get(`/runs/${run.id}/pods/0/${route}`)).status).toBe(httpStatusCodes.UNAUTHORIZED);
      }
    );

    it.each([
      ['results', '/results', httpStatusCodes.OK],
      ['timeseries', '/timeseries', httpStatusCodes.OK],
      ["a pod's report", '/pods/0/report', httpStatusCodes.NOT_FOUND],
    ])('should keep %s open without a token', async function (_name, path, status) {
      expect((await request(t.app).get(`/runs/${run.id}${path}`)).status).toBe(status);
    });

    const everyRoute: [string, (auth?: string) => Promise<request.Response>][] = [
      ['POST setup', async (auth) => post(0, 'setup', { data: 1 }, auth)],
      ['GET setup', async (auth) => get(1, 'setup', auth)],
      ['POST load-done', async (auth) => post(1, 'load-done', {}, auth)],
      ['GET load-done', async (auth) => get(0, 'load-done', auth)],
      ['POST teardown', async (auth) => post(0, 'teardown', { ok: true }, auth)],
    ];

    it.each(everyRoute)('should refuse %s with a wrong token with 401 and store nothing', async function (_name, send) {
      expect((await send('Bearer not-the-token')).status).toBe(httpStatusCodes.UNAUTHORIZED);
      await expect(prisma.runSetup.count()).resolves.toBe(0);
      await expect(prisma.runPodLoadDone.count()).resolves.toBe(0);
      await expect(prisma.run.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ teardownStatus: null });
    });

    it.each(everyRoute)('should refuse %s for an ended run with 409 and store nothing', async function (_name, send) {
      await prisma.run.update({ where: { id: run.id }, data: { state: 'aborted' } });

      const response = await send();

      expect(response.status).toBe(httpStatusCodes.CONFLICT);
      expect(response.body).toEqual({ message: `run ${run.id} has already ended as aborted` });
      await expect(prisma.runSetup.count()).resolves.toBe(0);
      await expect(prisma.runPodLoadDone.count()).resolves.toBe(0);
      await expect(prisma.run.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ teardownStatus: null });
    });
  });

  describe('Sad Path', function () {
    // The run ends in a transaction that is still open when the request, which passed authorization, writes.
    const endWhile = async (during: () => Promise<void>): Promise<void> => {
      let locked = (): void => undefined;
      const isLocked = new Promise<void>((resolve) => {
        locked = resolve;
      });
      let release = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const ending = prisma.$transaction(async (tx) => {
        await tx.run.update({ where: { id: run.id }, data: { state: 'passed' } });
        locked();
        await gate;
      });
      await isLocked;
      const racing = during();
      await new Promise((resolve) => setTimeout(resolve, 300));
      release();
      await Promise.all([ending, racing]);
    };

    it('should refuse setup data, load done and a teardown outcome that arrive while the run is ending, and store nothing', async function () {
      await prisma.run.update({ where: { id: run.id }, data: { state: 'collecting' } });

      await endWhile(async () => {
        const [setup, done, teardown] = await Promise.all([
          post(0, 'setup', { data: 1 }),
          post(1, 'load-done', {}),
          post(0, 'teardown', { ok: true }),
        ]);

        expect([setup.status, done.status, teardown.status]).toEqual([httpStatusCodes.CONFLICT, httpStatusCodes.CONFLICT, httpStatusCodes.CONFLICT]);
      });

      await expect(prisma.runSetup.count()).resolves.toBe(0);
      await expect(prisma.runPodLoadDone.count()).resolves.toBe(0);
      await expect(prisma.run.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ teardownStatus: null });
    });
  });
});
