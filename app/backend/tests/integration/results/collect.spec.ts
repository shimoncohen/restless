import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { describe, beforeAll, beforeEach, afterAll, it, expect, vi } from 'vitest';
import type { components } from '@openapi';
import type { PrismaClient, Run as DbRun } from '@src/db/prisma/generated/client/client';
import { Collector } from '@src/results/models/collector';
import { createTestApp, resetDb, testPrisma, type TestApp } from '@tests/helpers/testApp';

type RunRequest = components['schemas']['runRequest'];
type Run = components['schemas']['run'];

const fixture = (name: string): Buffer => readFileSync(`tests/fixtures/results/${name}`);
// One read-only item at 150 req/s: two pods with the test config.
const twoPods: RunRequest = {
  environment: 'dev',
  items: [{ scenario: 'httpbin-get', profile: 'load', rate: 150, durationSec: 10 }],
  targets: { 'httpbin-get': 'http://httpbin.test' },
  startedBy: 'collect test',
};
const onePod = (goals?: RunRequest['overall']): RunRequest => ({ ...twoPods, items: [{ ...twoPods.items[0]!, rate: 20, goals }] });

describe('collecting results', function () {
  let prisma: PrismaClient;
  let t: TestApp;
  let collector: Collector;

  const start = async (request: RunRequest): Promise<Run> => {
    const run = (await t.requestSender.createRun({ requestBody: request })).body as Run;
    await prisma.run.update({ where: { id: run.id }, data: { state: 'collecting', collectingAt: new Date(), startedAt: new Date() } });
    return run;
  };
  const uploaded = async (runId: string, pod: number, exitCode: number, files: Partial<Record<'summary' | 'samples', Buffer>>): Promise<void> => {
    for (const [kind, gzip] of Object.entries(files) as ['summary' | 'samples', Buffer][]) {
      await prisma.runArtifact.create({ data: { runId, pod, kind, gzip: Uint8Array.from(gzip), size: gzip.length } });
    }
    await prisma.runPod.create({ data: { runId, pod, exitCode } });
  };
  const row = async (id: string): Promise<DbRun> => prisma.run.findUniqueOrThrow({ where: { id } });

  beforeAll(function () {
    prisma = testPrisma();
  });

  beforeEach(async function () {
    await resetDb(prisma);
    t = await createTestApp(prisma);
    collector = t.container.resolve(Collector);
  });

  afterAll(async function () {
    await prisma.$disconnect();
  });

  it('should merge both pods, store the results and series, drop the samples and setup data, and release the lock', async function () {
    const run = await start(twoPods);
    await prisma.runSetup.create({ data: { runId: run.id, data: 1 } });
    await uploaded(run.id, 0, 0, { samples: fixture('two-pod-0.samples.csv.gz') });
    await uploaded(run.id, 1, 0, { samples: fixture('two-pod-1.samples.csv.gz') });

    await collector.collectRuns();

    await expect(row(run.id)).resolves.toMatchObject({ state: 'passed', verdict: 'passed', reason: null, exitCodes: [0, 0], incomplete: false });

    const results = await prisma.runResult.findMany({ where: { runId: run.id }, orderBy: { id: 'asc' } });

    expect(results.map((r) => [r.item, r.requests, r.errors])).toEqual([
      [0, 269, 0],
      [null, 269, 0],
    ]);
    expect(results[0]?.p95Ms).toBeCloseTo(0.406635, 6);
    expect(results[0]?.goals).toEqual([
      { goal: 'p95Ms', target: 200, actual: results[0]?.p95Ms, ok: true },
      { goal: 'errorRate', target: 0.01, actual: 0, ok: true },
      { goal: 'checkRate', target: 0.99, actual: 1, ok: true },
    ]);
    await expect(prisma.runTimeseries.count({ where: { runId: run.id, item: 0 } })).resolves.toBeGreaterThanOrEqual(2);
    await expect(prisma.runArtifact.count({ where: { runId: run.id } })).resolves.toBe(0);
    await expect(prisma.runSetup.count()).resolves.toBe(0);
    await expect(prisma.targetLock.count()).resolves.toBe(0);
  });

  it('should end a run that broke a goal as failed, naming the goal', async function () {
    const run = await start(onePod({ p95Ms: 0.001 }));
    await uploaded(run.id, 0, 99, { samples: fixture('two-pod-0.samples.csv.gz'), summary: fixture('one-pod.summary.json.gz') });

    await collector.collectRuns();

    const ended = await row(run.id);

    expect(ended).toMatchObject({ state: 'failed', verdict: 'failed' });
    expect(ended.reason).toMatch(/^failed goals: item 0 p95Ms was 0\.4\d*, goal 0\.001$/);
  });

  it('should fail a run whose item sent no requests, naming the item', async function () {
    const run = await start({ ...onePod(), items: [...onePod().items, { ...twoPods.items[0]!, rate: 20 }] });
    await uploaded(run.id, 0, 0, { samples: fixture('two-pod-0.samples.csv.gz') });

    await collector.collectRuns();

    const ended = await row(run.id);

    expect(ended).toMatchObject({ state: 'failed', verdict: 'failed' });
    expect(ended.reason).toContain('item 1 produced no requests');
  });

  it('should end a one-pod run that exited 99 on a safety limit as aborted, and still judge its goals', async function () {
    const run = await start(onePod());
    const summary = gzipSync('{"metrics":{"http_req_failed{phase:load}":{"thresholds":{"rate<=0.2":{"ok":false}}}}}');
    await uploaded(run.id, 0, 99, { samples: fixture('two-pod-0.samples.csv.gz'), summary });

    await collector.collectRuns();

    await expect(row(run.id)).resolves.toMatchObject({ state: 'aborted', reason: 'pod 0 tripped a safety limit (exit 99)', verdict: 'passed' });
  });

  it('should use the Kubernetes exit code for the safety check when the pod never reported one', async function () {
    const run = await start(onePod());
    const summary = gzipSync('{"metrics":{"http_req_failed{phase:load}":{"thresholds":{"rate<=0.2":{"ok":false}}}}}');
    await uploaded(run.id, 0, 99, { samples: fixture('two-pod-0.samples.csv.gz'), summary });
    await prisma.runPod.deleteMany({ where: { runId: run.id } });
    await prisma.run.update({ where: { id: run.id }, data: { exitCodes: [99], collectingAt: new Date(0) } });

    await collector.collectRuns();

    await expect(row(run.id)).resolves.toMatchObject({ state: 'aborted', reason: 'pod 0 tripped a safety limit (exit 99)' });
  });

  it('should judge a one-pod run that exited 99 by the merge when its summary is missing or unreadable', async function () {
    const missing = await start(onePod({ p95Ms: 0.001 }));
    await uploaded(missing.id, 0, 99, { samples: fixture('two-pod-0.samples.csv.gz') });

    await collector.collectRuns();

    await expect(row(missing.id)).resolves.toMatchObject({ state: 'failed', verdict: 'failed' });

    await prisma.targetLock.deleteMany();
    const unreadable = await start(onePod());
    await uploaded(unreadable.id, 0, 99, { samples: fixture('two-pod-0.samples.csv.gz'), summary: gzipSync('not json') });

    await collector.collectRuns();

    await expect(row(unreadable.id)).resolves.toMatchObject({ state: 'passed', verdict: 'passed' });
  });

  it('should judge a stopped run from what its pods uploaded', async function () {
    const run = await start(twoPods);
    await prisma.run.update({ where: { id: run.id }, data: { stopRequestedAt: new Date(), exitCodes: [null, null] } });
    await uploaded(run.id, 0, 105, { samples: fixture('two-pod-0.samples.csv.gz') });
    await uploaded(run.id, 1, 105, { samples: fixture('two-pod-1.samples.csv.gz') });

    await collector.collectRuns();

    await expect(row(run.id)).resolves.toMatchObject({ state: 'aborted', reason: 'stopped by user', verdict: 'passed', exitCodes: [105, 105] });
    await expect(prisma.runResult.count({ where: { runId: run.id } })).resolves.toBe(2);
  });

  describe('a multi-pod run the backend stopped at its breakpoint', function () {
    const BREAKPOINT = 'breakpoint: p95Ms broke at about 480 req/s';
    const breakpointRun = { ...twoPods, items: [{ ...twoPods.items[0]!, profile: 'breakpoint' as const, goals: { p95Ms: 0.001 } }] };
    // 25 s of requests at 500 ms, so the breakpoint search finds a bucket after the 10 s abort delay.
    const slowSamples = gzipSync(
      [
        'metric_name,timestamp,metric_value,check,error,error_code,expected_response,group,method,name,proto,scenario,service,status',
        ...Array.from(
          { length: 250 },
          (_, i) => `http_req_duration,${1_794_000_000_000 + i * 100},500.000000,,,,true,,GET,GET /x,HTTP/1.1,item0,,200`
        ),
      ].join('\n') + '\n'
    );
    const stoppedAtBreakpoint = async (request: RunRequest, exitCodes: (number | null)[]): Promise<Run> => {
      const run = await start(request);
      await prisma.run.update({
        where: { id: run.id },
        data: { stopRequestedAt: new Date(), breakpointStoppedAt: new Date(), reason: BREAKPOINT, exitCodes },
      });

      return run;
    };

    it('should end as failed by the merged goals with the breakpoint rate and the stop reason', async function () {
      const run = await stoppedAtBreakpoint(breakpointRun, [null, null]);
      await uploaded(run.id, 0, 105, { samples: slowSamples });
      await uploaded(run.id, 1, 105, { samples: slowSamples });

      await collector.collectRuns();

      const ended = await row(run.id);

      expect(ended).toMatchObject({ state: 'failed', verdict: 'failed', exitCodes: [105, 105] });
      expect(ended.reason).toMatch(new RegExp(`^${BREAKPOINT}; failed goals: item 0 p95Ms was`));
      await expect(prisma.runResult.findFirst({ where: { runId: run.id, item: 0 } })).resolves.toMatchObject({
        breakpointRate: expect.any(Number) as number,
      });
    });

    it('should store the rate the live numbers stopped the run at as its breakpoint rate', async function () {
      const run = await stoppedAtBreakpoint(breakpointRun, [null, null]);
      await prisma.runItem.updateMany({ where: { runId: run.id, position: 0 }, data: { breakpointRate: 480.4 } });
      await uploaded(run.id, 0, 105, { samples: slowSamples });
      await uploaded(run.id, 1, 105, { samples: slowSamples });

      await collector.collectRuns();

      await expect(prisma.runResult.findFirst({ where: { runId: run.id, item: 0 } })).resolves.toMatchObject({ breakpointRate: 480.4 });
    });

    it('should end as passed when the exact samples meet the goals, keeping the stop reason', async function () {
      const run = await stoppedAtBreakpoint({ ...breakpointRun, items: [{ ...breakpointRun.items[0]!, goals: { p95Ms: 100_000 } }] }, [null, null]);
      await uploaded(run.id, 0, 105, { samples: fixture('two-pod-0.samples.csv.gz') });
      await uploaded(run.id, 1, 105, { samples: fixture('two-pod-1.samples.csv.gz') });

      await collector.collectRuns();

      await expect(row(run.id)).resolves.toMatchObject({ state: 'passed', verdict: 'passed', reason: BREAKPOINT });
    });

    it('should end as error and incomplete when the pods uploaded samples but never reported an exit code', async function () {
      const run = await stoppedAtBreakpoint(breakpointRun, [null, null]);
      await prisma.runArtifact.createMany({
        data: [0, 1].map((pod) => {
          const gzip = fixture(`two-pod-${pod}.samples.csv.gz`);
          return { runId: run.id, pod, kind: 'samples' as const, gzip: Uint8Array.from(gzip), size: gzip.length };
        }),
      });

      await collector.collectRuns(new Date(Date.now() + 60_000));

      await expect(row(run.id)).resolves.toMatchObject({ state: 'error', reason: 'pod 0 did not upload its results', incomplete: true });
    });
  });

  it('should wait for a missing pod, then end the run as error and incomplete with the other pod judged', async function () {
    const run = await start(twoPods);
    await uploaded(run.id, 0, 0, { samples: fixture('two-pod-0.samples.csv.gz') });

    await collector.collectRuns();

    await expect(row(run.id)).resolves.toMatchObject({ state: 'collecting' });

    await collector.collectRuns(new Date(Date.now() + 31_000));

    await expect(row(run.id)).resolves.toMatchObject({
      state: 'error',
      reason: 'pod 1 ended without an exit code',
      incomplete: true,
      verdict: 'passed',
    });
    await expect(prisma.runResult.findFirst({ where: { runId: run.id, item: 0 } })).resolves.toMatchObject({ requests: 135 });
  });

  it('should merge the samples of a pod that never reported an exit code and end the run as incomplete', async function () {
    const run = await start(onePod());
    await prisma.runArtifact.create({
      data: { runId: run.id, pod: 0, kind: 'samples', gzip: Uint8Array.from(fixture('two-pod-0.samples.csv.gz')), size: 1 },
    });

    await collector.collectRuns(new Date(Date.now() + 31_000));

    await expect(row(run.id)).resolves.toMatchObject({
      state: 'error',
      reason: 'pod 0 ended without an exit code',
      verdict: 'passed',
      incomplete: true,
    });
    await expect(prisma.runResult.findFirst({ where: { runId: run.id, item: 0 } })).resolves.toMatchObject({ requests: 135 });
  });

  it('should stop waiting for the missing pod of a stopped run after the short stopped grace', async function () {
    const run = await start(twoPods);
    await prisma.run.update({ where: { id: run.id }, data: { stopRequestedAt: new Date(), exitCodes: [null, null] } });
    await uploaded(run.id, 0, 105, { samples: fixture('two-pod-0.samples.csv.gz') });

    await collector.collectRuns();

    await expect(row(run.id)).resolves.toMatchObject({ state: 'collecting' });

    await collector.collectRuns(new Date(Date.now() + 6_000));

    await expect(row(run.id)).resolves.toMatchObject({ state: 'aborted', reason: 'stopped by user', verdict: 'passed', incomplete: true });
  });

  it('should count unreadable samples as missing', async function () {
    const run = await start(onePod());
    await uploaded(run.id, 0, 0, { samples: gzipSync('no header') });

    await collector.collectRuns();

    await expect(row(run.id)).resolves.toMatchObject({ state: 'error', reason: 'pod 0 did not upload its results', incomplete: true });
  });

  it('should end a run whose pods all failed to upload as error without results', async function () {
    const run = await start(onePod());

    await collector.collectRuns(new Date(Date.now() + 31_000));

    await expect(row(run.id)).resolves.toMatchObject({ state: 'error', reason: 'pod 0 ended without an exit code', verdict: null, incomplete: true });
    await expect(prisma.runResult.count()).resolves.toBe(0);
  });

  it('should leave a run that another replica judged first', async function () {
    const run = await start(onePod());
    await uploaded(run.id, 0, 0, { samples: fixture('two-pod-0.samples.csv.gz') });
    const [stale] = await prisma.run.findMany({ where: { id: run.id }, include: { items: true, podResults: true } });
    await prisma.run.update({ where: { id: run.id }, data: { state: 'passed' } });
    const collect = (collector as unknown as { collect: (r: typeof stale, now: Date) => Promise<void> }).collect.bind(collector);

    await collect(stale, new Date());

    await expect(prisma.runResult.count()).resolves.toBe(0);
    await expect(prisma.runArtifact.count()).resolves.toBe(1);
  });

  it('should judge again on the next tick when a pod uploaded while the run was being merged', async function () {
    const run = await start(twoPods);
    await uploaded(run.id, 0, 0, { samples: fixture('two-pod-0.samples.csv.gz') });
    const readSamples = (collector as unknown as { readSamples: (...args: unknown[]) => Promise<boolean> }).readSamples.bind(collector);
    vi.spyOn(collector as unknown as { readSamples: typeof readSamples }, 'readSamples').mockImplementationOnce(async (...args) => {
      const read = await readSamples(...args);
      await uploaded(run.id, 1, 0, { samples: fixture('two-pod-1.samples.csv.gz') });
      return read;
    });

    await collector.collectRuns(new Date(Date.now() + 31_000));

    await expect(row(run.id)).resolves.toMatchObject({ state: 'collecting' });
    await expect(prisma.runResult.count()).resolves.toBe(0);

    await collector.collectRuns();

    await expect(row(run.id)).resolves.toMatchObject({ state: 'passed', incomplete: false });
    await expect(prisma.runResult.findFirst({ where: { runId: run.id, item: 0 } })).resolves.toMatchObject({ requests: 269 });
  });

  it('should keep a run collecting while its merge throws, then end it as error without results once the cap has passed', async function () {
    const run = await start(onePod());
    await prisma.runSetup.create({ data: { runId: run.id, data: 1 } });
    await uploaded(run.id, 0, 0, { samples: fixture('two-pod-0.samples.csv.gz') });
    vi.spyOn(collector as unknown as { readSamples: () => Promise<boolean> }, 'readSamples').mockRejectedValue(new Error('boom'));

    await collector.collectRuns(new Date(Date.now() + 31_000));

    await expect(row(run.id)).resolves.toMatchObject({ state: 'collecting' });
    await expect(prisma.targetLock.count()).resolves.toBe(1);

    await collector.collectRuns(new Date(Date.now() + 3_600_000));

    await expect(row(run.id)).resolves.toMatchObject({ state: 'error', reason: 'could not judge results: boom', verdict: null });
    await expect(prisma.runResult.count()).resolves.toBe(0);
    await expect(prisma.runArtifact.count({ where: { runId: run.id, kind: 'samples' } })).resolves.toBe(0);
    await expect(prisma.runSetup.count()).resolves.toBe(0);
    await expect(prisma.targetLock.count()).resolves.toBe(0);
  });

  it('should prune reports past their retention and samples of runs that ended unjudged', async function () {
    const run = await start(onePod());
    const old = new Date(Date.now() - 366 * 86_400_000);
    await prisma.runArtifact.create({
      data: { runId: run.id, pod: 0, kind: 'report', gzip: Uint8Array.from(gzipSync('<html>')), size: 1, createdAt: old },
    });
    await prisma.runArtifact.create({ data: { runId: run.id, pod: 0, kind: 'samples', gzip: Uint8Array.from(gzipSync('x')), size: 1 } });

    await collector.prune();

    await expect(prisma.runArtifact.count()).resolves.toBe(1);

    await prisma.run.update({ where: { id: run.id }, data: { state: 'error' } });
    await collector.prune();

    await expect(prisma.runArtifact.count()).resolves.toBe(0);
  });

  it('should prune a run request log whole once its newest part is past the retention, and keep a log with a newer part whole', async function () {
    const requests = (runId: string, part: number, daysOld: number) => ({
      runId,
      pod: 0,
      kind: 'requests' as const,
      part,
      gzip: Uint8Array.from(gzipSync('{}\n')),
      size: 1,
      createdAt: new Date(Date.now() - daysOld * 86_400_000),
    });
    const expired = await start(onePod());
    const mixed = await start({ ...onePod(), targets: { 'httpbin-get': 'http://other.test' } });
    await prisma.run.updateMany({ data: { state: 'error' } });
    await prisma.runArtifact.createMany({
      data: [requests(expired.id, 0, 10), requests(expired.id, 1, 8), requests(mixed.id, 0, 10), requests(mixed.id, 1, 6)],
    });

    await collector.prune();

    await expect(prisma.runArtifact.findMany({ select: { runId: true, part: true }, orderBy: { part: 'asc' } })).resolves.toEqual([
      { runId: mixed.id, part: 0 },
      { runId: mixed.id, part: 1 },
    ]);
  });

  it('should keep the request log of a run it judges, and drop only its samples', async function () {
    const run = await start(onePod());
    await uploaded(run.id, 0, 0, { samples: fixture('two-pod-0.samples.csv.gz'), summary: fixture('one-pod.summary.json.gz') });
    await prisma.runArtifact.create({ data: { runId: run.id, pod: 0, kind: 'requests', part: 0, gzip: Uint8Array.from(gzipSync('{}\n')), size: 1 } });

    await collector.collectRuns();

    await expect(prisma.runArtifact.count({ where: { kind: 'requests' } })).resolves.toBe(1);
    await expect(prisma.runArtifact.count({ where: { kind: 'samples' } })).resolves.toBe(0);
  });
});
