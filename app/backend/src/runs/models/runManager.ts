import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import { StatusCodes } from 'http-status-codes';
import { inject, injectable } from 'tsyringe';
import type { components } from '@openapi';
import type { AppConfig } from '@common/appConfig';
import { BYTES_PER_MB, SERVICES } from '@common/constants';
import { HttpStatusError } from '@common/errors';
import type { Prisma, PrismaClient, RunState } from '@src/db/prisma/generated/client/client';
import { prepareRunSources } from '@src/catalog/models/sourceItems';
import { kubeErrorMessage, type KubeClient } from '@src/kube/kubeClient';
import type { ScenarioSource } from '@src/scenarios/scenarioSource';
import { cleanupOf, cleanupProblem, writingScenarios } from './cleanup';
import { buildJob, buildSourcesConfigMap, buildUploadSecret, jobName } from './jobSpec';
import { planRun, type RunPlan, type RunRequest } from './planning';
import { STOPPED_BY_USER, type RunEnd } from './runState';

type RunView = components['schemas']['run'];
type RunList = components['schemas']['runList'];
type RestartRequest = components['schemas']['restartRequest'];

interface RunFilter {
  environment?: string;
  state?: RunState;
  cleanup?: 'problem';
  limit: number;
  offset: number;
}

const ACTIVE_STATES: RunState[] = ['pending', 'starting', 'running'];

// Every backend replica takes this transaction-scoped lock before admitting a run, so the run count and the
// target locks are always checked against committed rows. Every writer that inserts target_locks must go through admit.
const ADMISSION_LOCK_KEY = 7_424_701;

// Time spent waiting for the advisory lock counts against the transaction timeout, so both bounds are explicit.
const ADMISSION_MAX_WAIT_MS = 10_000;
const ADMISSION_TIMEOUT_MS = 10_000;
const ADMISSION_TRANSACTION_OPTIONS = { maxWait: ADMISSION_MAX_WAIT_MS, timeout: ADMISSION_TIMEOUT_MS };

const UPLOAD_TOKEN_BYTES = 32;

const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');

const runInclude = { items: { orderBy: { position: 'asc' } }, podResults: { orderBy: { pod: 'asc' } } } satisfies Prisma.RunInclude;
type RunRow = Prisma.RunGetPayload<{ include: typeof runInclude }>;

const MEMORY_PER_VU_DECIMALS = 1;

function memoryPerVuMi(peakBytes: bigint | null, vusMax: number | null, podBaseMemoryMi: number): number | null {
  if (peakBytes === null || vusMax === null || vusMax === 0) return null;
  return Math.max(0, Number(((Number(peakBytes) / BYTES_PER_MB - podBaseMemoryMi) / vusMax).toFixed(MEMORY_PER_VU_DECIMALS)));
}

const toView = (row: RunRow, writing: string[], podBaseMemoryMi: number): RunView => ({
  id: row.id,
  environment: row.environment,
  state: row.state,
  startedBy: row.startedBy,
  image: row.image,
  pods: row.pods,
  peakRate: row.peakRate,
  targets: row.targets as RunView['targets'],
  ...(row.overall === null ? {} : { overall: row.overall as RunView['overall'] }),
  safety: row.safety as RunView['safety'],
  reason: row.reason,
  exitCodes: row.exitCodes as RunView['exitCodes'],
  oomKilledPods: row.oomKilledPods,
  podResults: row.podResults.map((p) => ({
    pod: p.pod,
    exitCode: p.exitCode,
    memoryPeakBytes: p.memoryPeakBytes === null ? null : Number(p.memoryPeakBytes),
    memoryLimitBytes: p.memoryLimitBytes === null ? null : Number(p.memoryLimitBytes),
    vusMax: p.vusMax,
    memoryPerVuMi: memoryPerVuMi(p.memoryPeakBytes, p.vusMax, podBaseMemoryMi),
  })),
  verdict: row.verdict,
  incomplete: row.incomplete,
  collectingAt: row.collectingAt?.toISOString() ?? null,
  restartedFrom: row.restartedFrom,
  stopRequestedAt: row.stopRequestedAt?.toISOString() ?? null,
  breakpointStoppedAt: row.breakpointStoppedAt?.toISOString() ?? null,
  createdAt: row.createdAt.toISOString(),
  startedAt: row.startedAt?.toISOString() ?? null,
  endedAt: row.endedAt?.toISOString() ?? null,
  items: row.items.map((item) => ({
    scenario: item.scenario,
    profile: item.profile,
    rate: item.rate,
    durationSec: item.durationSec,
    ...(item.goals === null ? {} : { goals: item.goals as RunView['items'][number]['goals'] }),
    ...(item.mix === null ? {} : { mix: item.mix as RunView['items'][number]['mix'] }),
    ...(item.values === null ? {} : { values: item.values as RunView['items'][number]['values'] }),
  })),
  cleanup: cleanupOf(row, writing),
});

const conflict = (message: string): HttpStatusError => new HttpStatusError(StatusCodes.CONFLICT, message);

const notActive = (run: RunView): HttpStatusError =>
  conflict(run.state === 'collecting' ? `run ${run.id} is collecting its results` : `run ${run.id} has already ended as ${run.state}`);

// Invariant: a terminal run holds no target locks. Every terminal transition deletes them in its own transaction:
// here, in admit for a restart, or in the collector.
async function endRun(prisma: PrismaClient, runId: string, end: RunEnd): Promise<boolean> {
  const { state, reason, startedAt } = end;
  const [ended] = await prisma.$transaction([
    prisma.run.updateMany({ where: { id: runId, state: { in: ACTIVE_STATES } }, data: { state, reason, startedAt, endedAt: new Date() } }),
    prisma.targetLock.deleteMany({ where: { runId } }),
    prisma.runSetup.deleteMany({ where: { runId } }),
  ]);
  return ended.count === 1;
}

@injectable()
class RunManager {
  public constructor(
    @inject(SERVICES.LOGGER) private readonly logger: Logger,
    @inject(SERVICES.PRISMA) private readonly prisma: PrismaClient,
    @inject(SERVICES.KUBE) private readonly kube: KubeClient,
    @inject(SERVICES.APP_CONFIG) private readonly config: AppConfig,
    @inject(SERVICES.SCENARIOS) private readonly scenarios: ScenarioSource
  ) {}

  public async createRun(request: RunRequest, restartOf?: string): Promise<RunView> {
    const planned = planRun(request, randomUUID(), this.config, this.scenarios);
    const sources = await prepareRunSources(this.scenarios, planned.run, restartOf !== undefined, planned.environment.name);
    const plan = { ...planned, run: { ...planned.run, items: sources.items } };
    if (sources.replaced.length > 0)
      this.logger.warn({ msg: 'restart replaced picked items the source no longer lists', replaced: sources.replaced });
    const uploadToken = randomBytes(UPLOAD_TOKEN_BYTES).toString('base64url');
    await this.admit(plan, restartOf, hashToken(uploadToken));
    const { runId } = plan.run;
    if (restartOf !== undefined) {
      // shortcut: the new Job starts while the old pods still run teardown after SIGTERM;
      // create it once the old Job is gone if a target cannot take that overlap.
      await this.kube
        .deleteJob(jobName(restartOf), this.config.kubernetes.terminationGraceSec)
        .catch((err: unknown) => this.logger.error({ msg: 'could not delete job of restarted run; the sweep retries', runId: restartOf, err }));
    }
    // A crash between the commit above and this call leaves a starting run without a Job; the sweep must clear it.
    try {
      const job = await this.kube.createJob(buildJob(plan, this.config.kubernetes, this.config.results, sources.file !== undefined));
      await this.kube.createSecret(buildUploadSecret(job, uploadToken));
      // The Job is still suspended, so no pod starts before its sources exist.
      if (sources.file !== undefined) await this.kube.createConfigMap(buildSourcesConfigMap(job, sources.file));
      await this.kube.resumeJob(jobName(runId));
    } catch (err) {
      await this.failStart(runId, err);
    }
    this.logger.info({ msg: 'run started', runId, environment: plan.environment.name, pods: plan.pods, peakRate: plan.peakRate });
    const run = await this.getRun(runId);
    // A stop that arrived before the Job existed could not delete it, and an ended run no longer holds its target locks.
    if (run.stopRequestedAt !== null || !ACTIVE_STATES.includes(run.state)) {
      await this.kube
        .deleteJob(jobName(runId), this.config.kubernetes.terminationGraceSec)
        .catch((err: unknown) => this.logger.error({ msg: 'could not delete job of run stopped during start; the sweep retries', runId, err }));
    }
    return run;
  }

  /** The run ends when its pods are gone: they may still run teardown, so its target locks are held until then. */
  public async stopRun(id: string): Promise<RunView> {
    const { count } = await this.prisma.run.updateMany({
      where: { id, state: { in: ACTIVE_STATES }, stopRequestedAt: null },
      data: { stopRequestedAt: new Date() },
    });
    if (count === 0) {
      const current = await this.getRun(id);
      if (!ACTIVE_STATES.includes(current.state)) throw notActive(current);
      return current;
    }
    await this.deleteStoppedJob(id);
    this.logger.info({ msg: 'run stop requested', runId: id });
    return this.getRun(id);
  }

  /** Stops like a user stop, but the run is then judged on its results. False when the run was already stopped or ended. */
  public async stopAtBreakpoint(id: string, reason: string, breaking: { item: number; rate: number }): Promise<boolean> {
    const now = new Date();
    const stopped = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.run.updateMany({
        where: { id, state: { in: ACTIVE_STATES }, stopRequestedAt: null },
        data: { stopRequestedAt: now, breakpointStoppedAt: now, reason },
      });
      if (count === 0) return false;
      await tx.runItem.updateMany({ where: { runId: id, position: breaking.item }, data: { breakpointRate: breaking.rate } });
      return true;
    });
    if (!stopped) return false;
    await this.deleteStoppedJob(id);
    this.logger.info({ msg: 'run stopped at its breakpoint', runId: id, reason });
    return true;
  }

  public async restartRun(id: string, restart: RestartRequest): Promise<RunView> {
    const old = await this.getRun(id);
    if (!ACTIVE_STATES.includes(old.state)) throw notActive(old);
    if (restart.rates.length !== old.items.length) {
      throw new HttpStatusError(StatusCodes.BAD_REQUEST, `rates must have ${old.items.length} entries, one per item of run ${id}`);
    }
    const request: RunRequest = {
      environment: old.environment,
      items: old.items.map((item, i) => ({ ...item, rate: restart.rates[i] as number })),
      overall: old.overall,
      targets: old.targets,
      startedBy: old.startedBy,
      confirmEnvironment: restart.confirmEnvironment,
    };
    return this.createRun(request, id);
  }

  public async getRun(id: string): Promise<RunView> {
    const row = await this.prisma.run.findUnique({ where: { id }, include: runInclude });
    if (!row) throw new HttpStatusError(StatusCodes.NOT_FOUND, `run ${id} not found`);
    return toView(row, writingScenarios(this.scenarios), this.config.kubernetes.podBaseMemoryMi);
  }

  public async listRuns(filter: RunFilter): Promise<RunList> {
    const writing = writingScenarios(this.scenarios);
    const where: Prisma.RunWhereInput = {
      environment: filter.environment,
      state: filter.state,
      ...(filter.cleanup === 'problem' ? cleanupProblem(writing) : {}),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.run.findMany({
        where,
        include: runInclude,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        take: filter.limit,
        skip: filter.offset,
      }),
      this.prisma.run.count({ where }),
    ]);
    return { items: rows.map((row) => toView(row, writing, this.config.kubernetes.podBaseMemoryMi)), total };
  }

  private async deleteStoppedJob(id: string): Promise<void> {
    await this.kube
      .deleteJob(jobName(id), this.config.kubernetes.terminationGraceSec)
      .catch((err: unknown) => this.logger.error({ msg: 'could not delete job of stopped run; the watcher retries', runId: id, err }));
  }

  private async failStart(runId: string, err: unknown): Promise<never> {
    // The create may have reached Kubernetes before it failed, so a Job could exist without a run that owns it.
    await this.kube
      .deleteJob(jobName(runId), 0)
      .catch((deleteErr: unknown) => this.logger.error({ msg: 'could not delete job of failed start', runId, err: deleteErr }));
    const reason = `job creation failed: ${kubeErrorMessage(err)}`;
    try {
      await endRun(this.prisma, runId, { state: 'error', reason });
      this.logger.error({ msg: 'run failed to start', runId, reason });
    } catch (dbErr) {
      this.logger.error({ msg: `run ${runId}: could not record job creation failure`, runId, reason, err: dbErr });
    }
    throw new HttpStatusError(StatusCodes.BAD_GATEWAY, `run ${runId}: ${reason}`);
  }

  /** A restart ends the old run and hands its target locks to the new one in this transaction. */
  private async admit(plan: RunPlan, restartOf: string | undefined, uploadTokenHash: string): Promise<void> {
    const { limits, kubernetes } = this.config;
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ADMISSION_LOCK_KEY})`;
      if (restartOf !== undefined) {
        const now = new Date();
        const { count } = await tx.run.updateMany({
          where: { id: restartOf, state: { in: ACTIVE_STATES } },
          data: { state: 'aborted', reason: STOPPED_BY_USER, stopRequestedAt: now, endedAt: now },
        });
        if (count === 0) throw conflict(`run ${restartOf} has already ended`);
        await tx.targetLock.deleteMany({ where: { runId: restartOf } });
        await tx.runSetup.deleteMany({ where: { runId: restartOf } });
      }
      const active = await tx.run.count({ where: { state: { in: ACTIVE_STATES } } });
      if (active >= limits.maxConcurrentRuns) throw conflict(`${active} runs are active; the limit is ${limits.maxConcurrentRuns}`);
      const held = await tx.targetLock.findFirst({ where: { target: { in: plan.lockKeys } }, orderBy: { target: 'asc' } });
      if (held) throw conflict(`target host ${held.target} is in use by run ${held.runId}`);
      await tx.run.create({
        data: {
          id: plan.run.runId,
          environment: plan.environment.name,
          state: 'starting',
          startedBy: plan.startedBy,
          image: kubernetes.image,
          pods: plan.pods,
          peakRate: plan.peakRate,
          targets: plan.run.targets,
          overall: plan.run.overall,
          safety: plan.run.safety,
          restartedFrom: restartOf,
          uploadTokenHash,
          items: {
            create: plan.run.items.map((item, position) => ({
              position,
              scenario: item.scenario,
              profile: item.profile,
              rate: item.rate,
              durationSec: item.durationSec,
              goals: item.goals,
              mix: item.mix,
              values: item.values,
            })),
          },
          locks: { create: plan.lockKeys.map((target) => ({ target })) },
        },
      });
    }, ADMISSION_TRANSACTION_OPTIONS);
  }
}

export { RunManager, ACTIVE_STATES, endRun, hashToken };
export type { RunView, RunList, RunFilter, RestartRequest };
