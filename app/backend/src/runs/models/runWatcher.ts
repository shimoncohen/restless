import type { V1Job } from '@kubernetes/client-node';
import type { Logger } from 'pino';
import { inject, injectable } from 'tsyringe';
import type { AppConfig } from '@common/appConfig';
import { SERVICES } from '@common/constants';
import type { Prisma, PrismaClient } from '@src/db/prisma/generated/client/client';
import type { JobPod, KubeClient } from '@src/kube/kubeClient';
import type { LiveRelay } from '@src/live/models/liveRelay';
import { Collector } from '@src/results/models/collector';
import { ServiceMetrics } from '@src/results/models/serviceMetrics';
import { jobName, RUN_ID_LABEL } from './jobSpec';
import { ACTIVE_STATES, endRun } from './runManager';
import { assessRun, jobFinished, type RunSnapshot } from './runState';

const MS_PER_SEC = 1000;
const runSelect = {
  id: true,
  state: true,
  pods: true,
  createdAt: true,
  startedAt: true,
  stopRequestedAt: true,
  setup: { select: { error: true } },
} satisfies Prisma.RunSelect;
type WatchedRun = RunSnapshot & { id: string };

// One chained timer runs every tick, so ticks never overlap.
@injectable()
class RunWatcher {
  private timer: NodeJS.Timeout | undefined;
  private current: Promise<void> = Promise.resolve();
  private stopped = true;
  private nextSweepAt = 0;

  public constructor(
    @inject(SERVICES.LOGGER) private readonly logger: Logger,
    @inject(SERVICES.PRISMA) private readonly prisma: PrismaClient,
    @inject(SERVICES.KUBE) private readonly kube: KubeClient,
    @inject(SERVICES.APP_CONFIG) private readonly config: AppConfig,
    @inject(Collector) private readonly collector: Collector,
    @inject(ServiceMetrics) private readonly serviceMetrics: ServiceMetrics,
    @inject(SERVICES.LIVE) private readonly live: LiveRelay
  ) {}

  /** The first tick sweeps too, which reconciles the runs with the Jobs left from before a restart. */
  public start(): void {
    this.stopped = false;
    this.nextSweepAt = 0;
    this.schedule(0);
    this.serviceMetrics.start();
  }

  /** Waits for a tick in progress, so the database is not closed under it. */
  public async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.current;
    await this.serviceMetrics.stop();
  }

  public async tick(): Promise<void> {
    if (Date.now() >= this.nextSweepAt) {
      // The next sweep is scheduled even when this one fails, so a broken sweep neither blocks the watch nor retries every tick.
      await this.sweep().catch((err: unknown) => this.logger.error({ msg: 'run sweep failed', err }));
      this.nextSweepAt = Date.now() + this.config.kubernetes.sweepIntervalSec * MS_PER_SEC;
    }
    await this.watch().catch((err: unknown) => this.logger.error({ msg: 'run watch failed', err }));
    // shortcut: runs are judged one after another on the event loop, so a very long run's merge blocks the API and the next
    // tick for seconds; move the merge to a worker thread once runs of millions of requests are common.
    await this.collector.collectRuns().catch((err: unknown) => this.logger.error({ msg: 'collecting results failed', err }));
  }

  /** Runs with a Job, and stopped runs whose Job is gone. */
  public async watch(): Promise<void> {
    const runs = await this.activeRuns();
    this.live.sync(new Set(runs.map((run) => run.id)));
    if (runs.length === 0) return;
    const jobs = await this.jobsByRun();
    for (const run of runs) {
      const job = jobs.get(run.id);
      if (job === undefined && run.stopRequestedAt === null) continue;
      await this.guarded(run.id, async () => {
        const pods = job ? await this.kube.listPods(`${RUN_ID_LABEL}=${run.id}`) : [];
        this.live.track(
          run.id,
          pods.flatMap((pod) =>
            pod.phase === 'Running' && pod.podIP !== undefined && pod.index !== undefined ? [{ index: pod.index, ip: pod.podIP }] : []
          )
        );
        await this.apply(run, job, pods);
      });
    }
  }

  /** Active runs without a Job, and unfinished Jobs whose run has ended or is unknown. */
  public async sweep(): Promise<void> {
    // Jobs are listed before runs are read, so a run admitted in between is seen without its Job and kept by the grace period.
    // A Job exists only after its run committed, so a Job without an active run belongs to an ended or unknown run.
    const jobs = await this.jobsByRun();
    const runs = await this.activeRuns();
    for (const run of runs.filter((r) => !jobs.has(r.id))) await this.guarded(run.id, async () => this.apply(run, undefined, []));

    const active = new Set(runs.map((r) => r.id));
    const others = [...jobs.keys()].filter((id) => !active.has(id));
    for (const id of others) {
      const job = jobs.get(id) as V1Job;
      // Finished Jobs stay until their TTL, which keeps the pod logs for an hour.
      if (jobFinished(job) || job.metadata?.deletionTimestamp) continue;
      await this.guarded(id, async () => {
        this.logger.warn({ msg: 'deleting job of an ended or unknown run', runId: id });
        await this.kube.deleteJob(jobName(id), this.config.kubernetes.terminationGraceSec);
      });
    }
    await this.collector.prune().catch((err: unknown) => this.logger.error({ msg: 'pruning results failed', err }));
  }

  private schedule(delayMs: number): void {
    this.timer = setTimeout(() => {
      this.current = this.tick()
        .catch((err: unknown) => this.logger.error({ msg: 'run watcher tick failed', err }))
        .finally(() => {
          if (!this.stopped) this.schedule(this.config.kubernetes.pollIntervalSec * MS_PER_SEC);
        });
    }, delayMs);
  }

  private async activeRuns(): Promise<WatchedRun[]> {
    const runs = await this.prisma.run.findMany({ where: { state: { in: ACTIVE_STATES } }, select: runSelect });
    return runs.map(({ setup, ...run }) => ({ ...run, setupError: setup?.error }));
  }

  private async jobsByRun(): Promise<Map<string, V1Job>> {
    const jobs = await this.kube.listJobs(RUN_ID_LABEL);
    return new Map(jobs.map((job) => [job.metadata?.labels?.[RUN_ID_LABEL] ?? '', job]));
  }

  private async guarded(runId: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (err) {
      this.logger.error({ msg: 'could not process run; the next tick retries', runId, err });
    }
  }

  private async apply(run: WatchedRun, job: V1Job | undefined, pods: JobPod[]): Promise<void> {
    const { kubernetes } = this.config;
    const next = assessRun(run, job, pods, new Date(), kubernetes.startGraceSec);
    if (next === undefined) return;
    if (next.kind === 'running') {
      const { count } = await this.prisma.run.updateMany({
        where: { id: run.id, state: run.state },
        data: { state: 'running', startedAt: next.startedAt },
      });
      if (count === 1) this.logger.info({ msg: 'run running', runId: run.id });
      return;
    }
    if (next.kind === 'collect') {
      const { reason, exitCodes, oomKilledPods, startedAt } = next;
      // The target locks stay until the run is judged.
      const data = { state: 'collecting' as const, collectingAt: new Date(), exitCodes, oomKilledPods, startedAt };
      // A breakpoint stop's reason wins over the deadline, which can pass while its pods are still stopping.
      const withReason = await this.prisma.run.updateMany({
        where: { id: run.id, state: { in: ACTIVE_STATES }, breakpointStoppedAt: null },
        data: { ...data, reason: reason ?? undefined },
      });
      const { count } =
        withReason.count === 1 ? withReason : await this.prisma.run.updateMany({ where: { id: run.id, state: { in: ACTIVE_STATES } }, data });
      if (count === 1) this.logger.info({ msg: 'run collecting', runId: run.id, exitCodes });
      return;
    }
    if (next.kind === 'deleteJob' || next.deleteJob) await this.kube.deleteJob(jobName(run.id), kubernetes.terminationGraceSec);
    if (next.kind === 'end' && (await endRun(this.prisma, run.id, next))) {
      this.logger.info({ msg: 'run ended', runId: run.id, state: next.state, reason: next.reason });
    }
  }
}

export { RunWatcher };
