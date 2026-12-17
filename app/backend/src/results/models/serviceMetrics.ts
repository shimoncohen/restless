import type { Logger } from 'pino';
import { StatusCodes } from 'http-status-codes';
import { inject, injectable } from 'tsyringe';
import type { components } from '@openapi';
import type { AppConfig, EnvironmentConfig } from '@common/appConfig';
import { SERVICES } from '@common/constants';
import { HttpStatusError } from '@common/errors';
import { isCurrent } from '@src/catalog/models/instances';
import { lastScans } from '@src/catalog/models/environment';
import type { PrismaClient, ServiceMetricStatus } from '@src/db/prisma/generated/client/client';
import { kubeErrorMessage, type KubeClient } from '@src/kube/kubeClient';
import {
  matchers,
  averageLimitQueries,
  podLimitQueries,
  podUsageQueries,
  PrometheusClient,
  PrometheusError,
  rangeQueries,
  restartsQuery,
  stepFor,
  UNITS,
  type Point,
  type PodSeries,
  type RangeSeries,
  type SeriesName,
} from './prometheus';

type TargetMetricsView = components['schemas']['targetServiceMetrics'];

const MS_PER_SEC = 1000;
const MS_PER_DAY = 86_400_000;
// The last scrape lands up to 30 s after the run; one minute covers it.
const AFTER_RUN_SEC = 60;
const DEFAULT_DELAY_SEC = 90;
// Prometheus keeps 15 days, so an older run has nothing left to copy.
const COPY_WITHIN_DAYS = 14;
const RUNS_PER_TICK = 5;
const MAX_MESSAGE_LENGTH = 200;
const RANGE_SERIES: RangeSeries[] = ['cpu', 'memory', 'p95Ms', 'rate', 'errors5xx'];
const LIMIT_SERIES = ['cpuLimit', 'memoryLimit'] as const;
const VIEW_SERIES: (RangeSeries | (typeof LIMIT_SERIES)[number])[] = [...RANGE_SERIES, ...LIMIT_SERIES];
const POD_SERIES: PodSeries[] = ['cpu', 'memory', 'cpuLimit', 'memoryLimit'];

interface CopiedRun {
  id: string;
  environment: string;
  targets: unknown;
  startedAt: Date | null;
  endedAt: Date | null;
  serviceMetricsCopiedAt: Date | null;
}

interface Outcome {
  status: ServiceMetricStatus;
  message: string | null;
  series: { name: SeriesName; points: Point[] }[];
  pods: { pod: string; name: PodSeries; points: Point[] }[];
}

// A foreign-key or missing-row error means the run was deleted while it was copied.
const isGone = (err: unknown): boolean => (err as { code?: string }).code === 'P2003' || (err as { code?: string }).code === 'P2025';

const nothing = (status: ServiceMetricStatus, message: string | null = null): Outcome => ({ status, message, series: [], pods: [] });

const targetsOf = (run: CopiedRun): [string, string][] => Object.entries((run.targets ?? {}) as Record<string, string>);

@injectable()
class ServiceMetrics {
  private timer: NodeJS.Timeout | undefined;
  private current: Promise<void> = Promise.resolve();
  private stopped = true;

  public constructor(
    @inject(SERVICES.LOGGER) private readonly logger: Logger,
    @inject(SERVICES.PRISMA) private readonly prisma: PrismaClient,
    @inject(SERVICES.APP_CONFIG) private readonly config: AppConfig,
    @inject(SERVICES.KUBE) private readonly kube: KubeClient
  ) {}

  /** Copies on its own timer, so a Prometheus that hangs never holds up the run watcher. */
  public start(): void {
    this.stopped = false;
    this.schedule(0);
  }

  /** Waits for a copy in progress, so the database is not closed under it. */
  public async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.current;
  }

  // Found by the periodic tick, so a backend restart loses no run.
  public async copyDue(now = new Date()): Promise<void> {
    const delaySec = this.config.results.serviceMetricsDelaySec ?? DEFAULT_DELAY_SEC;
    const runs = await this.prisma.run.findMany({
      where: {
        startedAt: { not: null },
        endedAt: { lte: new Date(now.getTime() - delaySec * MS_PER_SEC), gte: new Date(now.getTime() - COPY_WITHIN_DAYS * MS_PER_DAY) },
        serviceMetricsCopiedAt: null,
      },
      select: { id: true, environment: true, targets: true, startedAt: true, endedAt: true, serviceMetricsCopiedAt: true },
      orderBy: { endedAt: 'asc' },
      take: RUNS_PER_TICK,
    });
    for (const run of runs) {
      await this.copy(run, undefined).catch((err: unknown) =>
        this.logger.error({ msg: 'could not copy service metrics; the next tick retries', runId: run.id, err })
      );
    }
  }

  public async retry(runId: string): Promise<TargetMetricsView[]> {
    const run = await this.prisma.run.findUnique({
      where: { id: runId },
      select: {
        id: true,
        environment: true,
        targets: true,
        startedAt: true,
        endedAt: true,
        serviceMetricsCopiedAt: true,
        serviceMetricStatus: { select: { target: true, status: true } },
      },
    });
    if (!run) throw new HttpStatusError(StatusCodes.NOT_FOUND, `run ${runId} not found`);
    if (run.startedAt === null || run.endedAt === null) throw new HttpStatusError(StatusCodes.CONFLICT, `run ${runId} has not ended`);
    const settled = new Set(run.serviceMetricStatus.filter((s) => s.status !== 'unavailable').map((s) => s.target));
    const again = new Set(
      targetsOf(run)
        .map(([target]) => target)
        .filter((target) => !settled.has(target))
    );
    if (again.size === 0) throw new HttpStatusError(StatusCodes.CONFLICT, `run ${runId} has no target whose metrics are unavailable or pending`);
    try {
      await this.copy(run, again);
    } catch (err) {
      if (isGone(err)) throw new HttpStatusError(StatusCodes.NOT_FOUND, `run ${runId} not found`);
      throw err;
    }
    return this.view(run);
  }

  /** Empty for a run that never started or has not ended. */
  public async view(run: CopiedRun, now = new Date()): Promise<TargetMetricsView[]> {
    if (run.startedAt === null || run.endedAt === null) return [];
    const [statuses, rows, podRows] = await Promise.all([
      this.prisma.runServiceMetricStatus.findMany({ where: { runId: run.id } }),
      this.prisma.runServiceMetric.findMany({ where: { runId: run.id }, orderBy: { series: 'asc' } }),
      this.prisma.runServicePodMetric.findMany({ where: { runId: run.id }, orderBy: { pod: 'asc' } }),
    ]);
    // Without a row, a target is still due a copy only while its run is inside the copy window and no pass has finished.
    const missing =
      run.serviceMetricsCopiedAt === null && run.endedAt.getTime() >= now.getTime() - COPY_WITHIN_DAYS * MS_PER_DAY ? 'pending' : 'notCopied';
    return targetsOf(run).map(([target]) => {
      const status = statuses.find((s) => s.target === target);
      const mine = rows.filter((r) => r.target === target);
      const restarts = mine.find((r) => r.series === 'restarts');
      return {
        target,
        status: status?.status ?? missing,
        message: status?.message ?? null,
        copiedAt: status?.copiedAt.toISOString() ?? null,
        restarts: (restarts?.points as Point[] | undefined)?.[0]?.[1] ?? null,
        series: VIEW_SERIES.flatMap((name) => {
          const row = mine.find((r) => r.series === name);
          return row ? [{ name, unit: row.unit, points: row.points as Point[] }] : [];
        }),
        pods: [...new Set(podRows.filter((r) => r.target === target).map((r) => r.pod))].map((pod) => ({
          pod,
          series: POD_SERIES.flatMap((name) => {
            const row = podRows.find((r) => r.target === target && r.pod === pod && r.series === name);
            return row ? [{ name, unit: row.unit, points: row.points as Point[] }] : [];
          }),
        })),
      };
    });
  }

  private schedule(delayMs: number): void {
    this.timer = setTimeout(() => {
      this.current = this.copyDue()
        .catch((err: unknown) => this.logger.error({ msg: 'copying service metrics failed', err }))
        .finally(() => {
          if (!this.stopped) this.schedule(this.config.kubernetes.pollIntervalSec * MS_PER_SEC);
        });
    }, delayMs);
  }

  private async copy(run: CopiedRun, only: Set<string> | undefined): Promise<void> {
    const environment = this.config.environments.find((e) => e.name === run.environment);
    const startSec = Math.floor((run.startedAt as Date).getTime() / MS_PER_SEC);
    const endSec = Math.floor((run.endedAt as Date).getTime() / MS_PER_SEC) + AFTER_RUN_SEC;
    const services = new Map<string, Promise<Awaited<ReturnType<KubeClient['listServices']>>>>();
    for (const [target, url] of targetsOf(run).filter(([name]) => only === undefined || only.has(name))) {
      const outcome = await this.copyTarget(run.id, environment, url, startSec, endSec, services);
      await this.store(run.id, target, outcome);
    }
    await this.prisma.run.update({ where: { id: run.id }, data: { serviceMetricsCopiedAt: new Date() } });
  }

  private async copyTarget(
    runId: string,
    environment: EnvironmentConfig | undefined,
    url: string,
    startSec: number,
    endSec: number,
    services: Map<string, Promise<Awaited<ReturnType<KubeClient['listServices']>>>>
  ): Promise<Outcome> {
    if (environment?.prometheusUrl === undefined) return nothing('notConfigured');
    let origin: string;
    try {
      origin = new URL(url).origin;
    } catch {
      return nothing('notScanned', 'the target URL is not valid');
    }
    try {
      const instances = await this.currentInstances(environment, origin);
      if (instances.length === 0) return nothing('notScanned', 'the target is not a Service found by a scan');
      if (instances.length > 1) {
        return nothing(
          'notScanned',
          `more than one scanned Service has this address: ${instances.map((i) => `${i.namespace}/${i.service}`).join(', ')}`
        );
      }
      const [instance] = instances as [{ namespace: string; service: string }];
      const { namespace } = instance;
      if (!services.has(namespace)) services.set(namespace, this.kube.listServices(namespace));
      const service = (await services.get(namespace))?.find((s) => s.name === instance.service);
      if (service === undefined) return nothing('notScanned', 'the Service is no longer in the cluster');
      if (Object.keys(service.selector).length === 0) return nothing('notReported', 'the Service selects no pods');
      return await this.query(environment.prometheusUrl, namespace, service.selector, startSec, endSec);
    } catch (err) {
      this.logger.warn({ msg: 'service metrics unavailable', runId, err });
      return nothing('unavailable', err instanceof PrometheusError ? err.message : kubeErrorMessage(err).slice(0, MAX_MESSAGE_LENGTH));
    }
  }

  private async currentInstances(environment: EnvironmentConfig, origin: string): Promise<{ namespace: string; service: string }[]> {
    const instances = await this.prisma.apiInstance.findMany({
      where: { api: { environment: environment.name }, baseUrl: origin, namespace: { not: null }, service: { not: null } },
      select: { name: true, namespace: true, service: true, lastSeenAt: true },
    });
    const scans = await lastScans(this.prisma, environment.name);
    return instances
      .filter((i) => isCurrent(i, environment.scanNamespaces ?? [], scans))
      .flatMap((i) => (i.namespace === null || i.service === null ? [] : [{ namespace: i.namespace, service: i.service }]))
      .sort((a, b) => `${a.namespace}/${a.service}`.localeCompare(`${b.namespace}/${b.service}`));
  }

  private async query(baseUrl: string, namespace: string, selector: Record<string, string>, startSec: number, endSec: number): Promise<Outcome> {
    const client = new PrometheusClient(baseUrl);
    const m = matchers(namespace, selector);
    const queries = rangeQueries(m);
    const usage = podUsageQueries(m);
    const limits = podLimitQueries(namespace, m);
    const averageLimits = averageLimitQueries(namespace, m);
    const step = stepFor(endSec - startSec);
    const podQueries: [PodSeries, string][] = [
      ['cpu', usage.cpu],
      ['memory', usage.memory],
      ['cpuLimit', limits.cpu],
      ['memoryLimit', limits.memory],
    ];
    const [restarts, cpuLimit, memoryLimit, perPod, ...ranges] = await Promise.all([
      client.queryValue(restartsQuery(namespace, m, endSec - startSec), endSec),
      client.queryRange(averageLimits.cpu, startSec, endSec, step),
      client.queryRange(averageLimits.memory, startSec, endSec, step),
      Promise.all(podQueries.map(async ([, query]) => client.queryRangeByPod(query, startSec, endSec, step))),
      ...RANGE_SERIES.map(async (name) => client.queryRange(queries[name], startSec, endSec, step)),
    ]);
    const series: Outcome['series'] = RANGE_SERIES.map((name, i) => ({ name, points: ranges[i] ?? [] })).filter((s) => s.points.length > 0);
    if (series.length === 0) return nothing('notReported', "no metrics from the Service's pods in the run window");
    // A pod or service without limits just has no limit series; that is not a gap in the copy.
    const missing = RANGE_SERIES.filter((name) => !series.some((s) => s.name === name));
    for (const [name, points] of [
      ['cpuLimit', cpuLimit],
      ['memoryLimit', memoryLimit],
    ] as const)
      if (points.length > 0) series.push({ name, points });
    const pods = podQueries.flatMap(([name], i) => (perPod[i] ?? []).map((p) => ({ pod: p.pod, name, points: p.points })));
    if (restarts !== undefined) series.push({ name: 'restarts', points: [[endSec, Math.round(restarts)]] });
    // kube-state-metrics covers only some namespaces, so missing restarts alone do not make the copy partial.
    return {
      status: missing.length === 0 ? 'ok' : 'partial',
      message: missing.length === 0 ? null : `no data for ${missing.join(', ')}`,
      series,
      pods,
    };
  }

  private async store(runId: string, target: string, outcome: Outcome): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      // A retry, a tick and a second replica can copy the same run; the lock lets them replace the rows one at a time.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${runId}))`;
      await tx.runServiceMetric.deleteMany({ where: { runId, target } });
      await tx.runServiceMetric.createMany({
        data: outcome.series.map((s) => ({ runId, target, series: s.name, unit: UNITS[s.name], points: s.points })),
      });
      await tx.runServicePodMetric.deleteMany({ where: { runId, target } });
      await tx.runServicePodMetric.createMany({
        data: outcome.pods.map((p) => ({ runId, target, pod: p.pod, series: p.name, unit: UNITS[p.name], points: p.points })),
      });
      await tx.runServiceMetricStatus.deleteMany({ where: { runId, target } });
      await tx.runServiceMetricStatus.create({ data: { runId, target, status: outcome.status, message: outcome.message } });
    });
  }
}

export { ServiceMetrics };
export type { TargetMetricsView };
