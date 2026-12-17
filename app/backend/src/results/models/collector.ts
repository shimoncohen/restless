import { gunzipSync } from 'node:zlib';
import type { Logger } from 'pino';
import { inject, injectable } from 'tsyringe';
import type { AppConfig, SafetyLimits } from '@common/appConfig';
import { SERVICES } from '@common/constants';
import type { Prisma, PrismaClient } from '@src/db/prisma/generated/client/client';
import { ACTIVE_STATES } from '@src/runs/models/runManager';
import { collectedEnd } from '@src/runs/models/runState';
import type { Goals, ScenarioSource } from '@src/scenarios/scenarioSource';
import { addSamples, mergeRun, type JudgedItem, type Samples } from './merge';
import { MAX_SUMMARY_BYTES } from './uploadManager';

const MS_PER_DAY = 86_400_000;
const MS_PER_SEC = 1000;
const EXIT_THRESHOLDS = 99;
const GIVE_UP_GRACE_MULTIPLE = 2;
const MIN_GIVE_UP_SEC = 300;
// A stopped run's pods are already gone, so only an upload in flight can still arrive.
const STOPPED_UPLOAD_GRACE_SEC = 5;
const MAX_REASON_LENGTH = 200;
// Inserting a long run's time series takes a moment; the default 5 s is too tight.
const COLLECT_TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 60_000 };

const collectingInclude = { items: { orderBy: { position: 'asc' } } } satisfies Prisma.RunInclude;
type CollectingRun = Prisma.RunGetPayload<{ include: typeof collectingInclude }>;

interface Summary {
  metrics?: Record<string, { thresholds?: Record<string, { ok?: boolean }> }>;
}

class UploadsChanged extends Error {}

/** The pods' exit codes and the uploaded files, as identity: two equal values mean no upload happened in between. */
async function uploadsOf(db: Prisma.TransactionClient, runId: string): Promise<string> {
  const [pods, files] = await Promise.all([
    db.runPod.findMany({ where: { runId }, select: { pod: true, exitCode: true, completedAt: true }, orderBy: { pod: 'asc' } }),
    db.runArtifact.findMany({
      where: { runId, kind: { in: ['samples', 'summary'] } },
      select: { pod: true, kind: true, createdAt: true },
      orderBy: [{ pod: 'asc' }, { kind: 'asc' }],
    }),
  ]);
  return JSON.stringify({ pods, files });
}

@injectable()
class Collector {
  public constructor(
    @inject(SERVICES.LOGGER) private readonly logger: Logger,
    @inject(SERVICES.PRISMA) private readonly prisma: PrismaClient,
    @inject(SERVICES.APP_CONFIG) private readonly config: AppConfig,
    @inject(SERVICES.SCENARIOS) private readonly scenarios: ScenarioSource
  ) {}

  /** Judges each collecting run once all of its pods reported, or once the wait for missing uploads is over. */
  public async collectRuns(now?: Date): Promise<void> {
    const runs = await this.prisma.run.findMany({ where: { state: 'collecting' }, include: collectingInclude });
    for (const run of runs) {
      const at = now ?? new Date();
      try {
        await this.collect(run, at);
      } catch (err) {
        this.logger.error({ msg: 'could not collect run; the next tick retries', runId: run.id, err });
        await this.giveUp(run, err, at);
      }
    }
  }

  // Samples of an unjudged run are never read again; judged runs drop theirs in the same transaction.
  public async prune(now = new Date()): Promise<void> {
    const before = new Date(now.getTime() - this.config.results.reportRetentionDays * MS_PER_DAY);
    const reports = await this.prisma.runArtifact.deleteMany({ where: { kind: 'report', createdAt: { lt: before } } });
    const samples = await this.prisma.runArtifact.deleteMany({
      where: { kind: 'samples', run: { state: { notIn: [...ACTIVE_STATES, 'collecting'] } } },
    });
    const requestsBefore = new Date(now.getTime() - this.config.results.requestsRetentionDays * MS_PER_DAY);
    // A run's log goes whole, once its newest part is old enough, so an export never has a hole.
    const expired = await this.prisma.runArtifact.groupBy({
      by: ['runId'],
      where: { kind: 'requests' },
      // eslint-disable-next-line @typescript-eslint/naming-convention -- Prisma names an aggregate filter after its operator
      having: { createdAt: { _max: { lt: requestsBefore } } },
    });
    const requests = await this.prisma.runArtifact.deleteMany({ where: { kind: 'requests', runId: { in: expired.map((r) => r.runId) } } });
    if (reports.count + samples.count + requests.count > 0)
      this.logger.info({ msg: 'pruned run artifacts', reports: reports.count, samples: samples.count, requests: requests.count });
  }

  // Without this a run whose results cannot be judged would hold its target locks forever.
  private async giveUp(run: CollectingRun, cause: unknown, now: Date): Promise<void> {
    const capSec = Math.max(GIVE_UP_GRACE_MULTIPLE * this.config.results.uploadGraceSec, MIN_GIVE_UP_SEC);
    if (now.getTime() - (run.collectingAt ?? now).getTime() < capSec * MS_PER_SEC) return;
    const message = (cause instanceof Error ? cause.message : String(cause)).slice(0, MAX_REASON_LENGTH);
    const reason = `could not judge results: ${message}`;
    try {
      const ended = await this.prisma.$transaction(async (tx) => {
        const { count } = await tx.run.updateMany({
          where: { id: run.id, state: 'collecting' },
          data: { state: 'error', reason, verdict: null, endedAt: now },
        });
        if (count === 0) return false;
        await tx.runArtifact.deleteMany({ where: { runId: run.id, kind: 'samples' } });
        await tx.targetLock.deleteMany({ where: { runId: run.id } });
        await tx.runSetup.deleteMany({ where: { runId: run.id } });
        return true;
      });
      if (ended) this.logger.error({ msg: 'run ended without being judged', runId: run.id, reason });
    } catch (err) {
      this.logger.error({ msg: 'could not end run that cannot be judged; the next tick retries', runId: run.id, err });
    }
  }

  private async collect(run: CollectingRun, now: Date): Promise<void> {
    const seen = await uploadsOf(this.prisma, run.id);
    const reported = new Map((await this.prisma.runPod.findMany({ where: { runId: run.id } })).map((p) => [p.pod, p.exitCode]));
    const since = (run.collectingAt ?? now).getTime();
    const graceSec =
      run.stopRequestedAt === null ? this.config.results.uploadGraceSec : Math.min(this.config.results.uploadGraceSec, STOPPED_UPLOAD_GRACE_SEC);
    if (reported.size < run.pods && now.getTime() - since < graceSec * MS_PER_SEC) return;

    // A pod can upload its samples and die before reporting its exit code: its samples count, the pod is still missing.
    const samples: Samples = new Map();
    const missing: number[] = [];
    let read = 0;
    for (let pod = 0; pod < run.pods; pod++) {
      const ok = await this.readSamples(run.id, pod, samples);
      if (ok) read++;
      if (!ok || !reported.has(pod)) missing.push(pod);
    }
    const items: JudgedItem[] = run.items.map((item) => ({ profile: item.profile, goals: this.goalsOf(item), stoppedAtRate: item.breakpointRate }));
    const overall = (run.overall ?? undefined) as Goals | undefined;
    const merged = mergeRun(samples, items, overall, (goals, stats) => this.scenarios.judgeGoals(goals, stats), this.scenarios.abortDelaySec);
    const verdict = reported.size === 0 && read === 0 ? null : merged.passed ? 'passed' : 'failed';
    const exitCode = reported.get(0) ?? (run.exitCodes as (number | null)[] | null)?.[0];
    const safetyTripped = run.pods === 1 && exitCode === EXIT_THRESHOLDS && (await this.safetyTripped(run.id, run.safety as SafetyLimits, run.items));
    const end = collectedEnd({
      pods: run.pods,
      stopRequested: run.stopRequestedAt !== null,
      reason: run.breakpointStoppedAt === null ? run.reason : null,
      breakpointReason: run.breakpointStoppedAt === null ? null : run.reason,
      exitCodes: (run.exitCodes ?? []) as (number | null)[],
      reported,
      missing,
      safetyTripped,
      verdict,
      failures: merged.failures,
    });

    try {
      const ended = await this.prisma.$transaction(async (tx) => {
        // The update holds the row lock until commit, so an upload that passed its own check waits and the re-check below sees it.
        const { count } = await tx.run.updateMany({
          where: { id: run.id, state: 'collecting' },
          data: { ...end, verdict, endedAt: now },
        });
        // Another backend replica judged it first.
        if (count === 0) return false;
        // A pod uploaded since the files were read; the next tick judges again with it.
        if ((await uploadsOf(tx, run.id)) !== seen) throw new UploadsChanged();
        if (verdict !== null) {
          await tx.runResult.createMany({ data: merged.results.map((r) => ({ ...r, runId: run.id })) });
          await tx.runTimeseries.createMany({ data: merged.timeseries.map((p) => ({ ...p, runId: run.id })) });
        }
        await tx.runArtifact.deleteMany({ where: { runId: run.id, kind: 'samples' } });
        await tx.targetLock.deleteMany({ where: { runId: run.id } });
        await tx.runSetup.deleteMany({ where: { runId: run.id } });
        return true;
      }, COLLECT_TRANSACTION_OPTIONS);
      if (ended) this.logger.info({ msg: 'run ended', runId: run.id, state: end.state, reason: end.reason, verdict, incomplete: end.incomplete });
    } catch (err) {
      if (!(err instanceof UploadsChanged)) throw err;
      this.logger.info({ msg: 'uploads arrived while judging; the next tick judges again', runId: run.id });
    }
  }

  /** False when the pod uploaded no samples or unreadable ones; the rows read before a read error stay in. */
  private async readSamples(runId: string, pod: number, samples: Samples): Promise<boolean> {
    const file = await this.prisma.runArtifact.findUnique({
      // eslint-disable-next-line @typescript-eslint/naming-convention -- Prisma names a compound key after its fields
      where: { runId_pod_kind_part: { runId, pod, kind: 'samples', part: 0 } },
      select: { gzip: true },
    });
    if (!file) return false;
    try {
      await addSamples(file.gzip, samples);
      return true;
    } catch (err) {
      this.logger.warn({ msg: 'unreadable samples', runId, pod, err });
      return false;
    }
  }

  /** The run's goals for the item; a scenario removed from the scenarios directory since keeps only the item's own. */
  private goalsOf(item: CollectingRun['items'][number]): Goals {
    const own = (item.goals ?? undefined) as Goals | undefined;
    try {
      return this.scenarios.itemGoals({ scenario: item.scenario, profile: item.profile, rate: item.rate, durationSec: item.durationSec, goals: own });
    } catch {
      return own ?? {};
    }
  }

  private async safetyTripped(runId: string, safety: SafetyLimits, items: { profile: string }[]): Promise<boolean> {
    const file = await this.prisma.runArtifact.findUnique({
      // eslint-disable-next-line @typescript-eslint/naming-convention -- Prisma names a compound key after its fields
      where: { runId_pod_kind_part: { runId, pod: 0, kind: 'summary', part: 0 } },
      select: { gzip: true },
    });
    if (!file) return false;
    let metrics: NonNullable<Summary['metrics']>;
    try {
      ({ metrics = {} } = JSON.parse(gunzipSync(file.gzip, { maxOutputLength: MAX_SUMMARY_BYTES }).toString('utf8')) as Summary);
    } catch (err) {
      this.logger.warn({ msg: 'unreadable summary', runId, err });
      return false;
    }
    return Object.entries(this.scenarios.safetyThresholds(safety, items)).some(([metric, rules]) =>
      rules.some((rule) => metrics[metric]?.thresholds?.[rule.threshold]?.ok === false)
    );
  }
}

export { Collector };
