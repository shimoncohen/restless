import { gunzipSync } from 'node:zlib';
import { StatusCodes } from 'http-status-codes';
import type { Logger } from 'pino';
import { inject, injectable } from 'tsyringe';
import type { components } from '@openapi';
import type { AppConfig } from '@common/appConfig';
import { SERVICES } from '@common/constants';
import { HttpStatusError } from '@common/errors';
import type { PrismaClient, RunResult } from '@src/db/prisma/generated/client/client';
import { cleanupOf, writingScenarios } from '@src/runs/models/cleanup';
import type { ScenarioSource } from '@src/scenarios/scenarioSource';
import { mergeSamplers, type PodSummary } from './merge';
import { ServiceMetrics } from './serviceMetrics';
import { MAX_SUMMARY_BYTES } from './uploadManager';

type ResultView = components['schemas']['result'];
type RunResultsView = components['schemas']['runResults'];
type RunTimeseriesView = components['schemas']['runTimeseries'];

const BUCKET_SEC = 5;
const MS_PER_DAY = 86_400_000;

const toView = ({ goals, ...row }: Omit<RunResult, 'id' | 'runId'>, peakRate: number | null): ResultView => ({
  ...row,
  peakRate,
  goals: goals as ResultView['goals'],
});

@injectable()
class ResultsReader {
  public constructor(
    @inject(SERVICES.LOGGER) private readonly logger: Logger,
    @inject(SERVICES.PRISMA) private readonly prisma: PrismaClient,
    @inject(SERVICES.APP_CONFIG) private readonly config: AppConfig,
    @inject(SERVICES.SCENARIOS) private readonly scenarios: ScenarioSource,
    @inject(ServiceMetrics) private readonly serviceMetrics: ServiceMetrics
  ) {}

  public async results(runId: string): Promise<RunResultsView> {
    const run = await this.prisma.run.findUnique({
      where: { id: runId },
      select: {
        id: true,
        environment: true,
        targets: true,
        startedAt: true,
        serviceMetricsCopiedAt: true,
        verdict: true,
        incomplete: true,
        requestsRefused: true,
        endedAt: true,
        teardownStatus: true,
        teardownMessage: true,
        items: { select: { scenario: true } },
        results: { omit: { id: true, runId: true }, orderBy: { item: { sort: 'asc', nulls: 'last' } } },
      },
    });
    if (!run) throw notFound(runId);
    // The highest 5-second bucket rate, from the same rows the "Over time" chart draws; no result column holds it.
    // eslint-disable-next-line @typescript-eslint/naming-convention -- Prisma names its aggregates with a leading underscore
    const grouped = await this.prisma.runTimeseries.groupBy({ by: ['item'], where: { runId }, _max: { rate: true } });
    const peaks = new Map(grouped.map((g) => [g.item, g._max.rate]));
    return {
      verdict: run.verdict,
      incomplete: run.incomplete,
      cleanup: cleanupOf(run, writingScenarios(this.scenarios)),
      results: run.results.map((row) => toView(row, peaks.get(row.item) ?? null)),
      samplers: run.items.some((item) => this.scenarios.hasSampler(item.scenario)) ? await this.samplers(runId) : [],
      serviceMetrics: await this.serviceMetrics.view(run),
      requests: await this.requests(runId, run.requestsRefused),
    };
  }

  /** 404 when the run has no parts. */
  public async requestsPartIds(runId: string): Promise<number[]> {
    const parts = await this.prisma.runArtifact.findMany({
      where: { runId, kind: 'requests' },
      orderBy: [{ pod: 'asc' }, { part: 'asc' }],
      select: { id: true },
    });
    if (parts.length > 0) return parts.map((p) => p.id);
    if (!(await this.prisma.run.findUnique({ where: { id: runId }, select: { id: true } }))) throw notFound(runId);
    throw new HttpStatusError(
      StatusCodes.NOT_FOUND,
      `run ${runId} has no request log: it ran before the export existed, its pods stored none, or it was deleted after ${this.config.results.requestsRetentionDays} days`
    );
  }

  /** One part at a time, so a long export never holds more than one part in memory; null when it was pruned meanwhile. */
  public async requestsPart(id: number): Promise<Buffer | null> {
    const file = await this.prisma.runArtifact.findUnique({ where: { id }, select: { gzip: true } });
    return file ? Buffer.from(file.gzip) : null;
  }

  public async timeseries(runId: string, limit: number, offset: number): Promise<RunTimeseriesView> {
    if (!(await this.prisma.run.findUnique({ where: { id: runId }, select: { id: true } }))) throw notFound(runId);
    const where = { runId };
    const [total, rows] = await Promise.all([
      this.prisma.runTimeseries.count({ where }),
      this.prisma.runTimeseries.findMany({
        where,
        orderBy: [{ item: { sort: 'asc', nulls: 'last' } }, { bucket: 'asc' }, { id: 'asc' }],
        skip: offset,
        take: limit,
      }),
    ]);
    const series = new Map<number | null, RunTimeseriesView['series'][number]['points']>();
    for (const p of rows) {
      const point = { t: p.bucket.toISOString(), rate: p.rate, errors: p.errors, p95Ms: p.p95Ms };
      const points = series.get(p.item);
      if (points) points.push(point);
      else series.set(p.item, [point]);
    }
    return { bucketSec: BUCKET_SEC, total, series: [...series].map(([item, points]) => ({ item, points })) };
  }

  public async report(runId: string, pod: number): Promise<Buffer> {
    const file = await this.prisma.runArtifact.findUnique({
      // eslint-disable-next-line @typescript-eslint/naming-convention -- Prisma names a compound key after its fields
      where: { runId_pod_kind_part: { runId, pod, kind: 'report', part: 0 } },
      select: { gzip: true },
    });
    if (file) return Buffer.from(file.gzip);
    throw new HttpStatusError(StatusCodes.NOT_FOUND, await this.missingReportReason(runId, pod));
  }

  private async requests(runId: string, refused: number): Promise<RunResultsView['requests']> {
    const [parts, summaries, pods] = await Promise.all([
      this.prisma.runArtifact.findMany({
        where: { runId, kind: 'requests' },
        select: { pod: true, part: true, size: true, lines: true, skipped: true },
      }),
      this.prisma.runArtifact.findMany({ where: { runId, kind: 'summary' }, select: { pod: true } }),
      this.prisma.runPod.findMany({ where: { runId }, select: { pod: true } }),
    ]);
    if (parts.length === 0) return null;
    const stored = new Set(parts.filter((p) => p.part === 0).map((p) => p.pod));
    const missingPods = [...new Set([...summaries, ...pods].map((p) => p.pod))].filter((pod) => !stored.has(pod)).sort((a, b) => a - b);
    const skippedByPod = new Map<number, number>();
    for (const p of parts) skippedByPod.set(p.pod, (skippedByPod.get(p.pod) ?? 0) + (p.skipped ?? 0));
    const truncatedPods = [...skippedByPod]
      .filter(([, n]) => n > 0)
      .map(([pod]) => pod)
      .sort((a, b) => a - b);
    return {
      lines: parts.reduce((sum, p) => sum + (p.lines ?? 0), 0),
      bytes: parts.reduce((sum, p) => sum + p.size, 0),
      pods: [...stored].sort((a, b) => a - b),
      missingPods,
      refused,
      skippedLines: [...skippedByPod.values()].reduce((sum, n) => sum + n, 0),
      truncatedPods,
      complete: missingPods.length === 0 && truncatedPods.length === 0 && refused === 0,
    };
  }

  /** A summary that cannot be read is skipped: the mix line is a courtesy and must not fail the results. */
  private async samplers(runId: string): Promise<RunResultsView['samplers']> {
    const files = await this.prisma.runArtifact.findMany({
      where: { runId, kind: 'summary' },
      orderBy: { pod: 'asc' },
      select: { pod: true, gzip: true },
    });
    const summaries: PodSummary[] = [];
    for (const { pod, gzip } of files) {
      try {
        summaries.push(JSON.parse(gunzipSync(gzip, { maxOutputLength: MAX_SUMMARY_BYTES }).toString('utf8')) as PodSummary);
      } catch (err) {
        this.logger.warn({ msg: 'unreadable summary, so its request mix is left out', runId, pod, err });
      }
    }
    return mergeSamplers(summaries);
  }

  // Pruning goes by the report's own upload time, which is no later than the run's end and no earlier than its start.
  private async missingReportReason(runId: string, pod: number): Promise<string> {
    const run = await this.prisma.run.findUnique({ where: { id: runId }, select: { startedAt: true, createdAt: true, endedAt: true } });
    if (!run) return `run ${runId} not found`;
    if (!run.endedAt) return `run ${runId} has not ended, so pod ${pod} has no report yet`;
    const days = this.config.results.reportRetentionDays;
    const cutoff = Date.now() - days * MS_PER_DAY;
    if (run.endedAt.getTime() < cutoff) return `run ${runId} ended more than ${days} days ago, so its report from pod ${pod} has expired`;
    if ((run.startedAt ?? run.createdAt).getTime() < cutoff)
      return `run ${runId} has no report from pod ${pod}: it may have expired, or k6 wrote none (runs under about 20 seconds), or the pod did not upload it`;
    return `run ${runId} has no report from pod ${pod}: k6 writes none for runs shorter than about 20 seconds, or the pod did not upload it`;
  }
}

const notFound = (runId: string): HttpStatusError => new HttpStatusError(StatusCodes.NOT_FOUND, `run ${runId} not found`);

export { ResultsReader };
