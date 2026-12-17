import type { Logger } from 'pino';
import { inject, injectable } from 'tsyringe';
import { SERVICES } from '@common/constants';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import { RunManager } from '@src/runs/models/runManager';
import type { Goals, ScenarioSource } from '@src/scenarios/scenarioSource';
import type { LiveMessage, LiveRelay } from './liveRelay';
import type { LiveWindow } from './mergeWindows';

const BREAKING_WINDOWS_TO_STOP = 3;
const MIN_PODS = 2;
const MIN_REQUESTS_PER_POD = 2;
const MS_PER_SEC = 1000;

interface ItemWatch {
  goals: Goals;
  firstAt: number | undefined;
  breaking: { count: number; goal: string; rate: number } | undefined;
}

interface RunWatch {
  pods: number;
  items: Map<number, ItemWatch>;
  stopped: boolean;
}

/** A one-pod run's k6 aborts itself on a breakpoint goal; across pods only the merged live numbers can tell. */
@injectable()
class BreakpointWatch {
  private readonly runs = new Map<string, Promise<RunWatch | undefined>>();
  private unlisten: (() => void) | undefined;

  public constructor(
    @inject(SERVICES.LOGGER) private readonly logger: Logger,
    @inject(SERVICES.PRISMA) private readonly prisma: PrismaClient,
    @inject(SERVICES.SCENARIOS) private readonly scenarios: ScenarioSource,
    @inject(RunManager) private readonly manager: RunManager,
    @inject(SERVICES.LIVE) private readonly relay: LiveRelay
  ) {}

  public start(): void {
    this.unlisten = this.relay.listen((runId, message) => {
      void this.handle(runId, message).catch((err: unknown) => this.logger.error({ msg: 'breakpoint watch failed', runId, err }));
    });
  }

  public stop(): void {
    this.unlisten?.();
  }

  // The windows of one run are judged one after another, so the count of breaking windows never races.
  private async handle(runId: string, message: LiveMessage): Promise<void> {
    if (message.type === 'end') {
      this.runs.delete(runId);
      return;
    }
    if (message.type !== 'window' || message.window.item === null) return;
    const { window } = message;
    const previous =
      this.runs.get(runId) ??
      this.load(runId).catch((err: unknown) => {
        this.runs.delete(runId);
        throw err;
      });
    const current = previous.then(async (watch) => {
      if (watch === undefined) return watch;
      // A failed stop leaves the count as it is, so the next breaking window tries again.
      await this.judge(runId, watch, window).catch((err: unknown) => this.logger.error({ msg: 'could not stop run at its breakpoint', runId, err }));
      return watch;
    });
    this.runs.set(runId, current);
    await current;
  }

  private async load(runId: string): Promise<RunWatch | undefined> {
    const run = await this.prisma.run.findUnique({ where: { id: runId }, select: { pods: true, items: { orderBy: { position: 'asc' } } } });
    if (!run || run.pods < MIN_PODS) return undefined;
    const items = new Map<number, ItemWatch>();
    run.items.forEach((item, index) => {
      if (item.profile !== 'breakpoint') return;
      const own = (item.goals ?? undefined) as Goals | undefined;
      let goals = own ?? {};
      try {
        goals = this.scenarios.itemGoals({
          scenario: item.scenario,
          profile: item.profile,
          rate: item.rate,
          durationSec: item.durationSec,
          goals: own,
        });
      } catch {
        // A scenario removed since keeps only the item's own goals, as when the results are judged.
      }
      items.set(index, { goals, firstAt: undefined, breaking: undefined });
    });
    return { pods: run.pods, items, stopped: false };
  }

  private async judge(runId: string, watch: RunWatch, window: LiveWindow): Promise<void> {
    const item = watch.items.get(window.item as number);
    if (item === undefined || watch.stopped || window.requests === 0) return;
    item.firstAt ??= window.at;
    if (window.at - item.firstAt < this.scenarios.abortDelaySec * MS_PER_SEC) return;
    if (window.requests < MIN_REQUESTS_PER_POD * window.pods) return;

    const stats = {
      p95Ms: window.p95Ms,
      p99Ms: window.p99Ms,
      errorRate: window.failed / window.requests,
      achievedRate: window.rate,
      checksRate: window.checksRate,
    };
    const broken = this.scenarios.judgeGoals(item.goals, stats).find((verdict) => !verdict.ok);
    if (broken === undefined) {
      item.breaking = undefined;
      return;
    }
    item.breaking = { count: (item.breaking?.count ?? 0) + 1, goal: item.breaking?.goal ?? broken.goal, rate: item.breaking?.rate ?? window.rate };
    if (item.breaking.count < BREAKING_WINDOWS_TO_STOP) return;
    const reason = `breakpoint: ${item.breaking.goal} broke at about ${Math.round(item.breaking.rate)} req/s`;
    await this.manager.stopAtBreakpoint(runId, reason, { item: window.item as number, rate: item.breaking.rate });
    watch.stopped = true;
  }
}

export { BreakpointWatch };
