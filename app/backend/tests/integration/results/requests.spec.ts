import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, beforeAll, beforeEach, afterAll, it, expect, vi } from 'vitest';
import httpStatusCodes from 'http-status-codes';
import request from 'supertest';
import type { components } from '@openapi';
import { SERVICES } from '@common/constants';
import type { AppConfig } from '@common/appConfig';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import { ResultsReader } from '@src/results/models/resultsReader';
import { UploadManager } from '@src/results/models/uploadManager';
import { createTestApp, resetDb, testPrisma, type TestApp } from '@tests/helpers/testApp';

type Run = components['schemas']['run'];
type RunResults = components['schemas']['runResults'];

const MB = 1_048_576;

describe('request export', function () {
  let prisma: PrismaClient;
  let t: TestApp;
  let run: Run;
  let token: string;

  const ndjson = (...lines: string[]): Buffer => gzipSync(lines.map((l) => `${l}\n`).join(''));
  const upload = (pod: number, part: number, body: Buffer, lines = 1, auth = `Bearer ${token}`, truncated?: number): request.Test =>
    request(t.app)
      .post(`/runs/${run.id}/pods/${pod}/artifacts/requests/${part}`)
      .set('authorization', auth)
      .set('content-type', 'application/gzip')
      .set('x-restless-lines', String(lines))
      .set(truncated === undefined ? {} : { 'x-restless-truncated': String(truncated) })
      .send(body);
  const results = async (): Promise<RunResults> => (await t.requestSender.getRunResults({ pathParams: { runId: run.id } })).body as RunResults;
  const budget = (mb: number): void => {
    t.container.resolve<AppConfig>(SERVICES.APP_CONFIG).results.requestsBudgetMb = mb;
  };
  const download = async (): Promise<request.Response> =>
    request(t.app)
      .get(`/runs/${run.id}/requests`)
      .set('Accept-Encoding', 'gzip')
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      });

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
          items: [{ scenario: 'httpbin', profile: 'load', rate: 150, durationSec: 60 }],
          targets: { httpbin: 'http://httpbin.test' },
          startedBy: 'requests test',
        },
      })
    ).body as Run;
    token = t.kube.secrets.get(`restless-${run.id}`)?.stringData?.token ?? '';
  });

  afterAll(async function () {
    await prisma.$disconnect();
  });

  describe('upload', function () {
    it('should store parts per pod, and replace a part that is uploaded again', async function () {
      expect((await upload(0, 0, ndjson('{"a":1}'))).status).toBe(httpStatusCodes.NO_CONTENT);
      expect((await upload(0, 1, ndjson('{"a":2}', '{"a":3}'), 2)).status).toBe(httpStatusCodes.NO_CONTENT);
      expect((await upload(0, 1, ndjson('{"a":4}'), 1)).status).toBe(httpStatusCodes.NO_CONTENT);

      const stored = await prisma.runArtifact.findMany({ where: { runId: run.id }, orderBy: [{ pod: 'asc' }, { part: 'asc' }] });

      expect(stored.map((a) => [a.pod, a.kind, a.part, a.lines])).toEqual([
        [0, 'requests', 0, 1],
        [0, 'requests', 1, 1],
      ]);
    });

    it('should refuse a part without the lines header, a part that is not gzip and a wrong token', async function () {
      const noHeader = await request(t.app)
        .post(`/runs/${run.id}/pods/0/artifacts/requests/0`)
        .set('authorization', `Bearer ${token}`)
        .set('content-type', 'application/gzip')
        .send(ndjson('{}'));

      expect(noHeader.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect((await upload(0, 0, Buffer.from('plain'))).status).toBe(httpStatusCodes.BAD_REQUEST);
      expect((await upload(0, 0, ndjson('{}'), 1, 'Bearer wrong')).status).toBe(httpStatusCodes.UNAUTHORIZED);
      await expect(prisma.runArtifact.count()).resolves.toBe(0);
    });

    it.each(['abc', '-1', '1.5'])('should refuse part number %s with 400', async function (part) {
      const res = await request(t.app)
        .post(`/runs/${run.id}/pods/0/artifacts/requests/${part}`)
        .set('authorization', `Bearer ${token}`)
        .set('content-type', 'application/gzip')
        .set('x-restless-lines', '1')
        .send(ndjson('{}'));

      expect(res.status).toBe(httpStatusCodes.BAD_REQUEST);
      await expect(prisma.runArtifact.count()).resolves.toBe(0);
    });

    it('should not accept requests on the generic artifact route', async function () {
      const response = await request(t.app)
        .post(`/runs/${run.id}/pods/0/artifacts/requests`)
        .set('authorization', `Bearer ${token}`)
        .set('content-type', 'application/gzip')
        .send(ndjson('{}'));

      expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
      await expect(prisma.runArtifact.count()).resolves.toBe(0);
    });

    it('should keep the stored copy of a part when its replacement is refused at the confirm check', async function () {
      budget(1);
      const old = ndjson('{"old":1}');

      expect((await upload(0, 0, old)).status).toBe(httpStatusCodes.NO_CONTENT);

      // Passes the declared-size check, which runs before the body is read, but not the check of what is stored.
      const manager = t.container.resolve(UploadManager);
      const big = gzipSync(randomBytes(MB));

      await expect(manager.storeRequestsPart(run.id, 0, 0, 5, big)).rejects.toMatchObject({ status: httpStatusCodes.REQUEST_TOO_LONG });

      const stored = await prisma.runArtifact.findMany({ where: { runId: run.id, kind: 'requests' } });

      expect(stored.map((a) => [a.pod, a.part, a.lines, a.size])).toEqual([[0, 0, 1, old.length]]);
      expect(Buffer.from(stored[0]!.gzip).equals(old)).toBe(true);
    });

    it('should accept a part uploaded again at the same size when the budget is nearly full', async function () {
      budget(1);
      const part = gzipSync(randomBytes(MB - 1000));

      expect((await upload(0, 0, part)).status).toBe(httpStatusCodes.NO_CONTENT);

      expect((await upload(0, 0, part)).status).toBe(httpStatusCodes.NO_CONTENT);
    });

    it('should refuse at least one of two concurrent parts that together pass the budget, and keep the total within it', async function () {
      budget(1);
      const manager = t.container.resolve(UploadManager);
      const parts = [gzipSync(randomBytes(600_000)), gzipSync(randomBytes(600_000))];

      const outcomes = await Promise.allSettled(parts.map(async (p, pod) => manager.storeRequestsPart(run.id, pod, 0, 1, p)));

      expect(outcomes.some((o) => o.status === 'rejected')).toBe(true);

      const sizes = await prisma.runArtifact.findMany({ where: { kind: 'requests' }, select: { size: true } });

      expect(sizes.reduce((sum, a) => sum + a.size, 0)).toBeLessThanOrEqual(MB);
    });

    it('should refuse with 413 before reading the body when the declared size passes the budget, and count it', async function () {
      budget(1);
      await prisma.runArtifact.create({
        data: { runId: run.id, pod: 1, kind: 'requests', part: 0, gzip: Uint8Array.from(ndjson('{}')), size: MB - 5, lines: 1 },
      });

      const response = await upload(0, 0, ndjson('{"a":1}'));

      expect(response.status).toBe(httpStatusCodes.REQUEST_TOO_LONG);
      expect((response.body as { message: string }).message).toContain('requestsBudgetMb');
      await expect(prisma.runArtifact.count({ where: { pod: 0 } })).resolves.toBe(0);
      await expect(prisma.run.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ requestsRefused: 1 });
    });

    it('should undo the part and answer 413 when parts uploaded together pass the budget', async function () {
      budget(1);
      const big = gzipSync(Buffer.alloc(0));
      // Stored by the time this part confirms, though its own declared size fitted.
      await prisma.runArtifact.create({
        data: { runId: run.id, pod: 1, kind: 'requests', part: 0, gzip: Uint8Array.from(big), size: MB - big.length + 1, lines: 1 },
      });
      const part = ndjson('{"a":1}');
      const manager = t.container.resolve(UploadManager);

      await expect(manager.storeRequestsPart(run.id, 0, 0, 1, part)).rejects.toMatchObject({ status: httpStatusCodes.REQUEST_TOO_LONG });

      await expect(prisma.runArtifact.count({ where: { pod: 0, kind: 'requests' } })).resolves.toBe(0);
      await expect(prisma.run.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ requestsRefused: 1 });
    });
  });

  describe('download', function () {
    it('should stream every part ordered by pod then part, as gzip members that decompress to all lines', async function () {
      await upload(0, 0, ndjson('{"n":"p0a"}'));
      await upload(0, 1, ndjson('{"n":"p0b"}'));
      await upload(0, 2, ndjson('{"n":"p0c"}'));
      await prisma.runArtifact.create({
        data: { runId: run.id, pod: 1, kind: 'requests', part: 0, gzip: Uint8Array.from(ndjson('{"n":"p1a"}')), size: 1, lines: 1 },
      });
      // Written out of order so the order comes from the query, not from the insert.
      await upload(0, 0, ndjson('{"n":"p0a2"}'));

      const response = await download();

      expect(response.status).toBe(httpStatusCodes.OK);
      expect(response.headers['content-type']).toBe('application/gzip');
      expect(response.headers['content-encoding']).toBeUndefined();
      expect(response.headers['cache-control']).toBe('no-transform');
      expect(response.headers['content-disposition']).toBe(`attachment; filename="restless-run-${run.id}-requests.ndjson.gz"`);
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(gunzipSync(response.body as Buffer).toString()).toBe('{"n":"p0a2"}\n{"n":"p0b"}\n{"n":"p0c"}\n{"n":"p1a"}\n');
    });

    it('should stop reading parts when the client goes away mid-download', async function () {
      const total = 40;
      await prisma.runArtifact.createMany({
        data: Array.from({ length: total }, (_, part) => ({
          runId: run.id,
          pod: 0,
          kind: 'requests' as const,
          part,
          gzip: Uint8Array.from(ndjson(`{"n":${part}}`)),
          size: 1,
          lines: 1,
        })),
      });
      const reader = t.container.resolve(ResultsReader);
      const original = reader.requestsPart.bind(reader);
      const fetched = vi.spyOn(reader, 'requestsPart').mockImplementation(async (id) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return original(id);
      });
      const server = http.createServer(t.app).listen(0);
      try {
        const { port } = server.address() as AddressInfo;
        await new Promise<void>((resolve) => {
          const req = http.get({ port, path: `/runs/${run.id}/requests` }, (res) => {
            res.once('data', () => {
              req.destroy();
              resolve();
            });
          });
          req.on('error', () => undefined);
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        const settled = fetched.mock.calls.length;
        await new Promise((resolve) => setTimeout(resolve, 200));

        expect(settled).toBeLessThan(total);
        expect(fetched.mock.calls).toHaveLength(settled);
      } finally {
        server.closeAllConnections();
        server.close();
      }
    });

    it('should answer 404 for a run without parts, and for an unknown run', async function () {
      const none = await t.requestSender.getRunRequests({ pathParams: { runId: run.id } });

      expect(none.status).toBe(httpStatusCodes.NOT_FOUND);
      expect(none).toSatisfyApiSpec();
      expect((none.body as { message: string }).message).toContain('no request log');
      expect((await t.requestSender.getRunRequests({ pathParams: { runId: 'unknown' } })).status).toBe(httpStatusCodes.NOT_FOUND);
    });
  });

  describe('results', function () {
    it('should report null for a run with no request log', async function () {
      expect((await results()).requests).toBeNull();
    });

    it('should total lines and bytes, and name a pod that finished without a first part', async function () {
      await upload(0, 0, ndjson('{}', '{}'), 2);
      await upload(0, 1, ndjson('{}'), 1);
      await prisma.runPod.createMany({
        data: [
          { runId: run.id, pod: 0, exitCode: 0 },
          { runId: run.id, pod: 1, exitCode: 0 },
        ],
      });

      const { requests } = await results();

      expect(requests).toMatchObject({ lines: 3, pods: [0], missingPods: [1], refused: 0, skippedLines: 0, truncatedPods: [], complete: false });
      expect(requests?.bytes).toBe(ndjson('{}', '{}').length + ndjson('{}').length);
    });

    it('should name a pod that only uploaded its summary as missing', async function () {
      await upload(0, 0, ndjson('{}'));
      await prisma.runArtifact.create({ data: { runId: run.id, pod: 1, kind: 'summary', gzip: Uint8Array.from(gzipSync('{}')), size: 1 } });

      expect((await results()).requests).toMatchObject({ pods: [0], missingPods: [1], complete: false });
    });

    it('should be complete when every pod has a first part and nothing was refused', async function () {
      await upload(0, 0, ndjson('{}'));
      await prisma.runPod.create({ data: { runId: run.id, pod: 0, exitCode: 0 } });

      expect((await results()).requests).toMatchObject({ missingPods: [], refused: 0, complete: true });
    });

    it('should store the skipped count of a last part, sum it, and name the pods that hit the cap', async function () {
      await upload(0, 0, ndjson('{}'), 1, undefined, 0);
      await upload(1, 0, ndjson('{}'));
      await upload(1, 1, ndjson('{}'), 1, undefined, 56);
      await prisma.runPod.createMany({ data: [0, 1].map((pod) => ({ runId: run.id, pod, exitCode: 0 })) });

      expect((await results()).requests).toMatchObject({ skippedLines: 56, truncatedPods: [1], missingPods: [], refused: 0, complete: false });
    });

    it('should refuse a negative truncated header', async function () {
      expect((await upload(0, 0, ndjson('{}'), 1, undefined, -1)).status).toBe(httpStatusCodes.BAD_REQUEST);
    });

    it('should be null when no part remains, also when parts were refused', async function () {
      await prisma.run.update({ where: { id: run.id }, data: { requestsRefused: 2 } });

      expect((await results()).requests).toBeNull();
    });
  });
});
