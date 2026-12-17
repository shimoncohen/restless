import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { describe, beforeAll, beforeEach, afterAll, it, expect } from 'vitest';
import httpStatusCodes from 'http-status-codes';
import request from 'supertest';
import type { components } from '@openapi';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import { Collector } from '@src/results/models/collector';
import { createTestApp, resetDb, testPrisma, type TestApp } from '@tests/helpers/testApp';

type Run = components['schemas']['run'];
type RunResults = components['schemas']['runResults'];
type RunList = components['schemas']['runList'];
type RunTimeseries = components['schemas']['runTimeseries'];

const MS_PER_DAY = 86_400_000;
const NO_CLEANUP = { status: 'none', message: null };

describe('results API', function () {
  let prisma: PrismaClient;
  let t: TestApp;
  let run: Run;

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
          items: [{ scenario: 'httpbin-get', profile: 'load', rate: 20, durationSec: 10 }],
          overall: { errorRate: 0.01 },
          targets: { 'httpbin-get': 'http://httpbin.test' },
          startedBy: 'results test',
        },
      })
    ).body as Run;
  });

  afterAll(async function () {
    await prisma.$disconnect();
  });

  const judge = async (): Promise<void> => {
    const samples = readFileSync('tests/fixtures/results/two-pod-0.samples.csv.gz');
    await prisma.run.update({ where: { id: run.id }, data: { state: 'collecting', collectingAt: new Date(), startedAt: new Date() } });
    await prisma.runArtifact.create({ data: { runId: run.id, pod: 0, kind: 'samples', gzip: Uint8Array.from(samples), size: samples.length } });
    await prisma.runPod.create({ data: { runId: run.id, pod: 0, exitCode: 0 } });
    await t.container.resolve(Collector).collectRuns();
  };

  it('should return the merged results per item and overall, with the goal verdicts', async function () {
    await judge();

    const response = await t.requestSender.getRunResults({ pathParams: { runId: run.id } });

    expect(response.status).toBe(httpStatusCodes.OK);
    expect(response).toSatisfyApiSpec();

    const body = response.body as RunResults;

    expect(body).toMatchObject({ verdict: 'passed', incomplete: false });
    expect(body.results.map((r) => r.item)).toEqual([0, null]);
    expect(body.results[0]).toMatchObject({ requests: 135, errors: 0, checksRate: 1, droppedIterations: 0, breakpointRate: null });
    expect(body.results[0]?.p95Ms).toBeCloseTo(0.4038123, 6);
    expect(body.results[1]).toMatchObject({ requests: 135, goals: [{ goal: 'errorRate', target: 0.01, actual: 0, ok: true }] });

    const series = ((await t.requestSender.getRunTimeseries({ pathParams: { runId: run.id } })).body as RunTimeseries).series;
    const peakOf = (item: number | null): number => Math.max(...(series.find((s) => s.item === item)?.points.map((p) => p.rate) ?? []));

    expect(body.results[0]?.peakRate).toBeGreaterThan(0);
    expect(body.results.map((r) => r.peakRate)).toEqual([peakOf(0), peakOf(null)]);

    const view = (await t.requestSender.getRun({ pathParams: { runId: run.id } })).body as Run;

    expect(view).toMatchObject({ state: 'passed', verdict: 'passed', incomplete: false });
    expect(view.collectingAt).toEqual(expect.any(String));
  });

  it('should return empty results for a run not judged yet', async function () {
    const response = await t.requestSender.getRunResults({ pathParams: { runId: run.id } });

    expect(response.status).toBe(httpStatusCodes.OK);
    expect(response).toSatisfyApiSpec();
    expect(response.body).toEqual({
      verdict: null,
      incomplete: false,
      cleanup: NO_CLEANUP,
      results: [],
      samplers: [],
      serviceMetrics: [],
      requests: null,
    });
    expect((await t.requestSender.getRun({ pathParams: { runId: run.id } })).body).toMatchObject({ verdict: null, collectingAt: null });
  });

  it('should return the 5-second series of each item, then of the whole run', async function () {
    await judge();

    const response = await t.requestSender.getRunTimeseries({ pathParams: { runId: run.id } });

    expect(response.status).toBe(httpStatusCodes.OK);
    expect(response).toSatisfyApiSpec();

    const body = response.body as RunTimeseries;

    expect(body.bucketSec).toBe(5);
    expect(body.series.map((s) => s.item)).toEqual([0, null]);
    expect(body.total).toBe((body.series[0]?.points.length ?? 0) * 2);
    expect(body.series[0]?.points.reduce((n, p) => n + p.rate * 5, 0)).toBe(135);
    expect(body.series[1]?.points).toEqual(body.series[0]?.points);
  });

  it('should page the series by points, splitting a series across pages', async function () {
    await judge();
    const all = (await t.requestSender.getRunTimeseries({ pathParams: { runId: run.id } })).body as RunTimeseries;
    const perSeries = all.series[0]?.points.length ?? 0;

    const page = await t.requestSender.getRunTimeseries({ pathParams: { runId: run.id }, queryParams: { limit: perSeries + 1, offset: 1 } });

    expect(page).toSatisfyApiSpec();

    const body = page.body as RunTimeseries;

    expect(body.total).toBe(perSeries * 2);
    expect(body.series.map((s) => [s.item, s.points.length])).toEqual([
      [0, perSeries - 1],
      [null, 2],
    ]);
    expect((await t.requestSender.getRunTimeseries({ pathParams: { runId: run.id }, queryParams: { limit: 20001 } })).status).toBe(
      httpStatusCodes.BAD_REQUEST
    );
  });

  it("should send a pod's HTML report gzip-encoded, as an attachment", async function () {
    await prisma.runArtifact.create({
      data: { runId: run.id, pod: 0, kind: 'report', gzip: Uint8Array.from(gzipSync('<html>report</html>')), size: 1 },
    });

    const response = await request(t.app).get(`/runs/${run.id}/pods/0/report`).set('Accept-Encoding', 'gzip');

    expect(response.status).toBe(httpStatusCodes.OK);
    expect(response).toSatisfyApiSpec();
    expect(response.headers['vary']).toBe('Accept-Encoding');
    expect(response.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(response.headers['content-encoding']).toBe('gzip');
    expect(response.headers['content-disposition']).toBe(`attachment; filename="${run.id}-pod-0-report.html"`);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.text).toBe('<html>report</html>');
  });

  it('should answer 404 for a missing report, saying whether it expired or was never uploaded', async function () {
    const get = async (): Promise<{ status: number; body: { message: string } }> => {
      const res = await t.requestSender.getPodReport({ pathParams: { runId: run.id, pod: 0 } });

      expect(res).toSatisfyApiSpec();

      return { status: res.status, body: res.body as { message: string } };
    };

    const running = await get();

    expect(running.status).toBe(httpStatusCodes.NOT_FOUND);
    expect(running.body.message).toBe(`run ${run.id} has not ended, so pod 0 has no report yet`);

    await prisma.run.update({ where: { id: run.id }, data: { state: 'passed', endedAt: new Date() } });

    expect((await get()).body.message).toBe(
      `run ${run.id} has no report from pod 0: k6 writes none for runs shorter than about 20 seconds, or the pod did not upload it`
    );

    await prisma.run.update({ where: { id: run.id }, data: { startedAt: new Date(Date.now() - 400 * MS_PER_DAY) } });

    expect((await get()).body.message).toBe(
      `run ${run.id} has no report from pod 0: it may have expired, or k6 wrote none (runs under about 20 seconds), or the pod did not upload it`
    );

    await prisma.run.update({ where: { id: run.id }, data: { endedAt: new Date(Date.now() - 400 * MS_PER_DAY) } });

    expect((await get()).body.message).toBe(`run ${run.id} ended more than 365 days ago, so its report from pod 0 has expired`);
  });

  it('should answer 404 for an unknown run', async function () {
    const responses = [
      await t.requestSender.getRunResults({ pathParams: { runId: 'unknown' } }),
      await t.requestSender.getRunTimeseries({ pathParams: { runId: 'unknown' } }),
      await t.requestSender.getPodReport({ pathParams: { runId: 'unknown', pod: 0 } }),
    ];

    for (const response of responses) {
      expect(response.status).toBe(httpStatusCodes.NOT_FOUND);
      expect(response).toSatisfyApiSpec();
    }
  });

  it('should return an empty series and the real total for an offset beyond the total', async function () {
    await judge();
    const all = (await t.requestSender.getRunTimeseries({ pathParams: { runId: run.id } })).body as RunTimeseries;

    const response = await t.requestSender.getRunTimeseries({ pathParams: { runId: run.id }, queryParams: { offset: all.total + 10 } });

    expect(response.status).toBe(httpStatusCodes.OK);
    expect(response).toSatisfyApiSpec();
    expect(response.body).toMatchObject({ total: all.total, series: [] });
  });

  it('should refuse a zero limit and a negative offset', async function () {
    const zeroLimit = await t.requestSender.getRunTimeseries({ pathParams: { runId: run.id }, queryParams: { limit: 0 } });
    const negativeOffset = await t.requestSender.getRunTimeseries({ pathParams: { runId: run.id }, queryParams: { offset: -1 } });

    expect(zeroLimit.status).toBe(httpStatusCodes.BAD_REQUEST);
    expect(negativeOffset.status).toBe(httpStatusCodes.BAD_REQUEST);
  });

  it('should return empty results for a run given up on', async function () {
    await prisma.run.update({ where: { id: run.id }, data: { state: 'error', endedAt: new Date() } });

    const response = await t.requestSender.getRunResults({ pathParams: { runId: run.id } });

    expect(response.status).toBe(httpStatusCodes.OK);
    expect(response).toSatisfyApiSpec();
    expect(response.body).toEqual({
      verdict: null,
      incomplete: false,
      cleanup: NO_CLEANUP,
      results: [],
      samplers: [],
      serviceMetrics: [],
      requests: null,
    });
  });

  describe('cleanup', function () {
    const writeRun = async (): Promise<Run> =>
      (
        await t.requestSender.createRun({
          requestBody: {
            environment: 'dev',
            items: [{ scenario: 'httpbin', profile: 'load', rate: 20, durationSec: 10 }],
            targets: { httpbin: 'http://other.test' },
            startedBy: 'results test',
          },
        })
      ).body as Run;
    const cleanupOf = async (runId: string): Promise<RunResults['cleanup']> => {
      const response = await t.requestSender.getRunResults({ pathParams: { runId } });

      expect(response).toSatisfyApiSpec();

      return (response.body as RunResults).cleanup;
    };
    const ended = { state: 'passed', endedAt: new Date() } as const;

    it('should show the teardown that pod 0 reported as ok', async function () {
      const write = await writeRun();
      await prisma.run.update({ where: { id: write.id }, data: { ...ended, teardownStatus: 'ok', teardownReportedAt: new Date() } });

      await expect(cleanupOf(write.id)).resolves.toEqual({ status: 'ok', message: null });
    });

    it('should show a failed teardown with its message', async function () {
      const write = await writeRun();
      await prisma.run.update({
        where: { id: write.id },
        data: { ...ended, teardownStatus: 'failed', teardownMessage: 'DELETE /anything answered 500', teardownReportedAt: new Date() },
      });

      await expect(cleanupOf(write.id)).resolves.toEqual({ status: 'failed', message: 'DELETE /anything answered 500' });
    });

    it('should show an ended write run whose teardown never reported as unconfirmed', async function () {
      const write = await writeRun();
      await prisma.run.update({ where: { id: write.id }, data: ended });

      await expect(cleanupOf(write.id)).resolves.toEqual({ status: 'unconfirmed', message: null });
    });

    it('should carry the cleanup on the run, and list only the runs whose cleanup failed or was not confirmed', async function () {
      const end = async (data: Parameters<typeof prisma.run.update>[0]['data']): Promise<Run> => {
        const write = await writeRun();
        await prisma.$transaction([
          prisma.run.update({ where: { id: write.id }, data }),
          prisma.targetLock.deleteMany({ where: { runId: write.id } }),
        ]);
        return write;
      };
      const ok = await end({ ...ended, teardownStatus: 'ok', teardownReportedAt: new Date() });
      const failed = await end({
        ...ended,
        teardownStatus: 'failed',
        teardownMessage: 'DELETE /anything answered 500',
        teardownReportedAt: new Date(),
      });
      const unconfirmed = await end(ended);
      await writeRun();

      const response = await t.requestSender.listRuns({ queryParams: { cleanup: 'problem' } });

      expect(response.status).toBe(httpStatusCodes.OK);
      expect(response).toSatisfyApiSpec();
      expect((response.body as RunList).items.map((r) => [r.id, r.cleanup])).toEqual([
        [unconfirmed.id, { status: 'unconfirmed', message: null }],
        [failed.id, { status: 'failed', message: 'DELETE /anything answered 500' }],
      ]);
      expect((response.body as RunList).total).toBe(2);
      expect(((await t.requestSender.getRun({ pathParams: { runId: ok.id } })).body as Run).cleanup).toEqual({ status: 'ok', message: null });
    });

    it('should show none for a write run that is still active, and for a read run that ended', async function () {
      const write = await writeRun();
      await prisma.run.update({ where: { id: run.id }, data: ended });

      await expect(cleanupOf(write.id)).resolves.toEqual(NO_CLEANUP);
      await expect(cleanupOf(run.id)).resolves.toEqual(NO_CLEANUP);
    });
  });
});
