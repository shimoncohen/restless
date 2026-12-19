import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { describe, beforeAll, beforeEach, afterAll, it, expect } from 'vitest';
import httpStatusCodes from 'http-status-codes';
import request from 'supertest';
import type { components } from '@openapi';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import { hashToken } from '@src/runs/models/runManager';
import { createTestApp, resetDb, testPrisma, type TestApp } from '@tests/helpers/testApp';

type Run = components['schemas']['run'];

describe('result uploads', function () {
  let prisma: PrismaClient;
  let t: TestApp;
  let run: Run;
  let token: string;

  const summary = gzipSync(JSON.stringify({ metrics: {} }));
  const upload = (kind: string, body: Buffer, auth = `Bearer ${token}`, pod = 0): request.Test =>
    request(t.app)
      .post(`/runs/${run.id}/pods/${pod}/artifacts/${kind}`)
      .set('authorization', auth)
      .set('content-type', 'application/gzip')
      .send(body);
  const complete = (exitCode: number, auth = `Bearer ${token}`, memory: Record<string, unknown> = {}): request.Test =>
    request(t.app)
      .post(`/runs/${run.id}/pods/0/complete`)
      .set('authorization', auth)
      .send({ exitCode, ...memory });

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
          items: [{ scenario: 'httpbin', profile: 'load', rate: 50, durationSec: 60 }],
          targets: { httpbin: 'http://httpbin.test' },
          startedBy: 'upload test',
        },
      })
    ).body as Run;
    token = t.kube.secrets.get(`restless-${run.id}`)?.stringData?.token ?? '';
  });

  afterAll(async function () {
    await prisma.$disconnect();
  });

  describe('Happy Path', function () {
    it('should store each file gzip-compressed, and replace it when the pod uploads it again', async function () {
      const report = gzipSync('<html>first</html>');
      const samples = gzipSync('metric_name,timestamp,metric_value\n');

      expect((await upload('summary', summary)).status).toBe(httpStatusCodes.NO_CONTENT);
      expect((await upload('report', report)).status).toBe(httpStatusCodes.NO_CONTENT);
      expect((await upload('samples', samples)).status).toBe(httpStatusCodes.NO_CONTENT);
      expect((await upload('report', gzipSync('<html>second</html>'))).status).toBe(httpStatusCodes.NO_CONTENT);

      const stored = await prisma.runArtifact.findMany({ where: { runId: run.id }, orderBy: { kind: 'asc' } });

      expect(stored.map((a) => [a.pod, a.kind, a.size])).toEqual([
        [0, 'summary', summary.length],
        [0, 'report', gzipSync('<html>second</html>').length],
        [0, 'samples', samples.length],
      ]);
      expect(Buffer.from(stored[0]!.gzip).equals(summary)).toBe(true);
    });

    it("should return a completed pod's exit code and memory numbers, also past 2^31 bytes, from GET /runs/{id}", async function () {
      const memory = { memoryPeakBytes: 3_000_000_000, memoryLimitBytes: 4_294_967_296 };

      expect((await complete(0, undefined, memory)).status).toBe(httpStatusCodes.NO_CONTENT);

      const response = await t.requestSender.getRun({ pathParams: { runId: run.id } });

      expect(response).toSatisfyApiSpec();
      expect(response.body).toMatchObject({ oomKilledPods: [], podResults: [{ pod: 0, exitCode: 0, ...memory }] });
    });

    it('should return null memory numbers for a pod that sent none, and zero for a zero', async function () {
      expect((await complete(0)).status).toBe(httpStatusCodes.NO_CONTENT);
      expect((await t.requestSender.getRun({ pathParams: { runId: run.id } })).body).toMatchObject({
        podResults: [{ pod: 0, exitCode: 0, memoryPeakBytes: null, memoryLimitBytes: null }],
      });

      expect((await complete(0, undefined, { memoryPeakBytes: 0 })).status).toBe(httpStatusCodes.NO_CONTENT);
      expect((await t.requestSender.getRun({ pathParams: { runId: run.id } })).body).toMatchObject({
        podResults: [{ memoryPeakBytes: 0, memoryLimitBytes: null }],
      });
    });

    it("should return the pod's highest VU count, and null when it sent none", async function () {
      expect((await complete(0, undefined, { vusMax: 94 })).status).toBe(httpStatusCodes.NO_CONTENT);
      expect((await t.requestSender.getRun({ pathParams: { runId: run.id } })).body).toMatchObject({ podResults: [{ pod: 0, vusMax: 94 }] });

      expect((await complete(0)).status).toBe(httpStatusCodes.NO_CONTENT);
      expect((await t.requestSender.getRun({ pathParams: { runId: run.id } })).body).toMatchObject({ podResults: [{ pod: 0, vusMax: null }] });
    });

    it('should return memory per VU as the peak less the pod base memory, over the highest VU count', async function () {
      const memoryPerVuMi = async (memory: Record<string, unknown>): Promise<unknown> => {
        expect((await complete(0, undefined, memory)).status).toBe(httpStatusCodes.NO_CONTENT);

        const response = await t.requestSender.getRun({ pathParams: { runId: run.id } });

        expect(response).toSatisfyApiSpec();

        return (response.body as { podResults: { memoryPerVuMi: unknown }[] }).podResults[0]?.memoryPerVuMi;
      };

      await expect(memoryPerVuMi({ memoryPeakBytes: 1024 * 1024 * 1024, vusMax: 96 })).resolves.toBe(10);
      await expect(memoryPerVuMi({ memoryPeakBytes: 100 * 1024 * 1024, vusMax: 3 })).resolves.toBe(12);
      await expect(memoryPerVuMi({ memoryPeakBytes: 200 * 1024 * 1024, vusMax: 3 })).resolves.toBe(45.3);
      await expect(memoryPerVuMi({ memoryPeakBytes: 32 * 1024 * 1024, vusMax: 4 })).resolves.toBe(0);
      await expect(memoryPerVuMi({ memoryPeakBytes: 1024 * 1024 * 1024, vusMax: 0 })).resolves.toBeNull();
      await expect(memoryPerVuMi({ memoryPeakBytes: 1024 * 1024 * 1024 })).resolves.toBeNull();
      await expect(memoryPerVuMi({ vusMax: 96 })).resolves.toBeNull();
    });

    it("should record the pod's exit code, and keep the latest one", async function () {
      expect((await complete(99)).status).toBe(httpStatusCodes.NO_CONTENT);
      expect((await complete(0)).status).toBe(httpStatusCodes.NO_CONTENT);

      await expect(prisma.runPod.findMany({ select: { runId: true, pod: true, exitCode: true } })).resolves.toEqual([
        { runId: run.id, pod: 0, exitCode: 0 },
      ]);
    });
  });

  describe('Bad Path', function () {
    it.each([
      ['a negative peak', { memoryPeakBytes: -1 }],
      ['a fractional peak', { memoryPeakBytes: 1.5 }],
      ['a peak past what a JSON number holds exactly', { memoryPeakBytes: 9_007_199_254_740_992 }],
      ['a string limit', { memoryLimitBytes: '512' }],
      ['a negative limit', { memoryLimitBytes: -5 }],
      ['a negative VU count', { vusMax: -1 }],
      ['a fractional VU count', { vusMax: 1.5 }],
    ])('should refuse %s', async function (_, memory) {
      expect((await complete(0, undefined, memory)).status).toBe(httpStatusCodes.BAD_REQUEST);
      await expect(prisma.runPod.count()).resolves.toBe(0);
    });

    it.each([
      ['no token', ''],
      ['another token', 'Bearer not-the-token'],
      ['the token without the Bearer scheme', 'TOKEN'],
    ])('should refuse an upload with %s with 401 and store nothing', async function (_name, auth) {
      const response = await upload('summary', summary, auth === 'TOKEN' ? token : auth);

      expect(response.status).toBe(httpStatusCodes.UNAUTHORIZED);
      expect((await complete(0, auth === 'TOKEN' ? token : auth)).status).toBe(httpStatusCodes.UNAUTHORIZED);
      await expect(prisma.runArtifact.count()).resolves.toBe(0);
      await expect(prisma.runPod.count()).resolves.toBe(0);
    });

    it("should refuse another run's token", async function () {
      await prisma.run.create({
        data: {
          id: 'other',
          environment: 'dev',
          state: 'running',
          startedBy: 'seed',
          image: 'img',
          pods: 1,
          peakRate: 1,
          targets: {},
          safety: {},
          uploadTokenHash: hashToken('x'),
        },
      });

      const response = await request(t.app)
        .post('/runs/other/pods/0/artifacts/summary')
        .set('authorization', `Bearer ${token}`)
        .set('content-type', 'application/gzip')
        .send(summary);

      expect(response.status).toBe(httpStatusCodes.UNAUTHORIZED);
    });

    it('should refuse every token for a run that has no token hash (started before uploads existed)', async function () {
      await prisma.run.update({ where: { id: run.id }, data: { uploadTokenHash: null } });

      expect((await upload('summary', summary)).status).toBe(httpStatusCodes.UNAUTHORIZED);
      expect((await complete(0)).status).toBe(httpStatusCodes.UNAUTHORIZED);
    });

    it('should refuse a pod index the run does not have', async function () {
      const response = await upload('summary', summary, `Bearer ${token}`, 1);

      expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect(response.body).toEqual({ message: `run ${run.id} has 1 pod` });
    });

    it('should refuse a body that is not gzip, and a summary that is not JSON', async function () {
      expect((await upload('report', Buffer.from('<html></html>'))).status).toBe(httpStatusCodes.BAD_REQUEST);

      const response = await upload('summary', gzipSync('not json'));

      expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect(response.body).toEqual({ message: 'the summary is not gzip-compressed JSON' });
    });

    it('should refuse a file over the upload limit with 413', async function () {
      const response = await upload('samples', Buffer.alloc(64 * 1024 * 1024 + 1, 0x1f));

      expect(response.status).toBe(httpStatusCodes.REQUEST_TOO_LONG);
    });

    it('should refuse a summary that decompresses to more than 16 MB with 413', async function () {
      const bomb = gzipSync(`{"pad":"${'a'.repeat(17 * 1024 * 1024)}"}`);

      const response = await upload('summary', bomb);

      expect(response.status).toBe(httpStatusCodes.REQUEST_TOO_LONG);
      expect(response.body).toEqual({ message: 'the summary is larger than 16 MB once decompressed' });
      await expect(prisma.runArtifact.count()).resolves.toBe(0);
    });

    it('should refuse uploads for a run that has ended with 409', async function () {
      await prisma.run.update({ where: { id: run.id }, data: { state: 'aborted' } });

      const response = await upload('summary', summary);

      expect(response.status).toBe(httpStatusCodes.CONFLICT);
      expect(response.body).toEqual({ message: `run ${run.id} has already ended as aborted` });
      expect((await complete(0)).status).toBe(httpStatusCodes.CONFLICT);
    });

    it('should accept uploads while the run is collecting', async function () {
      await prisma.run.update({ where: { id: run.id }, data: { state: 'collecting' } });

      expect((await upload('summary', summary)).status).toBe(httpStatusCodes.NO_CONTENT);
      expect((await complete(0)).status).toBe(httpStatusCodes.NO_CONTENT);
    });

    it('should answer 401, not 404, for an unknown run so run ids cannot be probed', async function () {
      const response = await request(t.app).post('/runs/unknown/pods/0/complete').set('authorization', `Bearer ${token}`).send({ exitCode: 0 });

      expect(response.status).toBe(httpStatusCodes.UNAUTHORIZED);
    });

    it("should answer 409 to a restarted run's old pod, which holds a token that matched", async function () {
      await t.requestSender.restartRun({ pathParams: { runId: run.id }, requestBody: { rates: [80] } });

      expect((await upload('summary', summary)).status).toBe(httpStatusCodes.CONFLICT);
      expect((await complete(0)).status).toBe(httpStatusCodes.CONFLICT);
    });

    describe('before the body is read', function () {
      // Sends only the headers and declares a huge body: the answer arrives only if the server does not wait for the body.
      const declare = async (auth: string): Promise<number> => {
        const server = http.createServer(t.app).listen(0);
        try {
          return await new Promise<number>((resolve, reject) => {
            const req = http.request(
              {
                port: (server.address() as AddressInfo).port,
                method: 'POST',
                path: `/runs/${run.id}/pods/0/artifacts/samples`,
                headers: { authorization: auth, 'content-type': 'application/gzip', 'content-length': 100 * 1024 * 1024 },
              },
              (res) => {
                res.resume();
                resolve(res.statusCode ?? 0);
              }
            );
            req.on('error', reject);
            req.flushHeaders();
          });
        } finally {
          server.closeAllConnections();
          server.close();
        }
      };

      it('should answer 401 to a bad token without waiting for a huge body', async function () {
        await expect(declare('Bearer not-the-token')).resolves.toBe(httpStatusCodes.UNAUTHORIZED);
      });

      it('should answer 413 to the right token declaring more than the limit, without waiting for the body', async function () {
        await expect(declare(`Bearer ${token}`)).resolves.toBe(httpStatusCodes.REQUEST_TOO_LONG);
      });
    });
  });

  describe('Sad Path', function () {
    // The run ends in a transaction that is still open when the upload, which passed authorization, starts.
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

    it('should refuse an artifact that arrives while the run is ending, and store nothing', async function () {
      await prisma.run.update({ where: { id: run.id }, data: { state: 'collecting' } });

      await endWhile(async () => {
        expect((await upload('samples', gzipSync('x'))).status).toBe(httpStatusCodes.CONFLICT);
      });

      await expect(prisma.runArtifact.count()).resolves.toBe(0);
    });

    it('should refuse an exit code that arrives while the run is ending, and store nothing', async function () {
      await prisma.run.update({ where: { id: run.id }, data: { state: 'collecting' } });

      await endWhile(async () => {
        expect((await complete(0)).status).toBe(httpStatusCodes.CONFLICT);
      });

      await expect(prisma.runPod.count()).resolves.toBe(0);
    });
  });
});
