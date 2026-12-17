import { pino } from 'pino';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import { BreakpointWatch } from '@src/live/models/breakpointWatch';
import type { LiveRelay, LiveMessage } from '@src/live/models/liveRelay';
import type { LiveWindow } from '@src/live/models/mergeWindows';
import type { RunManager } from '@src/runs/models/runManager';
import type { Goals, GoalStats, GoalVerdict, ScenarioSource } from '@src/scenarios/scenarioSource';

const ABORT_DELAY_SEC = 10;
const T0 = 1_795_000_000_000;

// The rules of scenarios/_lib/goals.js, so this test does not depend on the scenarios directory.
const judgeGoals = (goals: Goals, stats: GoalStats): GoalVerdict[] =>
  Object.entries(goals).map(([goal, target]) => {
    const actual = { p95Ms: stats.p95Ms, p99Ms: stats.p99Ms, errorRate: stats.errorRate, checkRate: stats.checksRate }[goal] ?? null;
    const ok = actual === null || (goal === 'errorRate' ? actual <= target : goal.endsWith('Ms') ? actual < target : actual >= target);

    return { goal, target, actual, ok };
  });

const window = (secs: number, over: Partial<LiveWindow> = {}): LiveWindow => ({
  at: T0 + secs * 1000,
  item: 0,
  requests: 100,
  failed: 0,
  rate: 50,
  p95Ms: 100,
  p99Ms: 150,
  checksRate: 1,
  pods: 2,
  ...over,
});
const BAD = { p95Ms: 900 };
const bad = (secs: number, over: Partial<LiveWindow> = {}): LiveWindow => window(secs, { ...BAD, ...over });
const good = (secs: number): LiveWindow => window(secs);

describe('BreakpointWatch', () => {
  let stopAtBreakpoint: ReturnType<typeof vi.fn>;
  let findUnique: ReturnType<typeof vi.fn>;
  let watch: BreakpointWatch;
  let listener: (runId: string, message: LiveMessage) => void;

  const run = (over: Record<string, unknown> = {}) => ({
    pods: 2,
    items: [{ scenario: 'httpbin', profile: 'breakpoint', rate: 100, durationSec: 60, goals: { p95Ms: 300 } }],
    ...over,
  });
  const feed = async (...windows: LiveWindow[]): Promise<void> => {
    for (const w of windows) listener('r1', { type: 'window', window: w });
    await vi.waitFor(() => expect(findUnique).toHaveBeenCalled());
    await new Promise((resolve) => setImmediate(resolve));
  };

  beforeEach(() => {
    stopAtBreakpoint = vi.fn().mockResolvedValue(true);
    findUnique = vi.fn().mockResolvedValue(run());
    const scenarios = {
      itemGoals: (item: { goals?: Goals }) => item.goals ?? {},
      judgeGoals,
      abortDelaySec: ABORT_DELAY_SEC,
    } as unknown as ScenarioSource;
    const relay = { listen: (cb: typeof listener) => ((listener = cb), () => undefined) } as unknown as LiveRelay;
    watch = new BreakpointWatch(
      pino({ enabled: false }),
      { run: { findUnique } } as unknown as PrismaClient,
      scenarios,
      { stopAtBreakpoint } as unknown as RunManager,
      relay
    );
    watch.start();
  });

  it('should stop the run when a breakpoint item breaks its goal for 3 windows in a row, naming the goal and the first rate', async () => {
    await feed(good(12), bad(22, { rate: 480 }), bad(24, { rate: 520 }), bad(26, { rate: 560 }));

    expect(stopAtBreakpoint).toHaveBeenCalledExactlyOnceWith('r1', 'breakpoint: p95Ms broke at about 480 req/s', { item: 0, rate: 480 });
  });

  it('should not stop after two breaking windows and a good one, and count again from zero', async () => {
    await feed(good(12), bad(22), bad(24), good(26), bad(28), bad(30));

    expect(stopAtBreakpoint).not.toHaveBeenCalled();

    await feed(bad(32));

    expect(stopAtBreakpoint).toHaveBeenCalledOnce();
  });

  it('should skip the windows inside the abort delay, counted from the first window with requests', async () => {
    await feed(bad(12), bad(14), bad(16), bad(18), bad(20));

    expect(stopAtBreakpoint).not.toHaveBeenCalled();

    await feed(bad(22), bad(24), bad(26));

    expect(stopAtBreakpoint).toHaveBeenCalledOnce();
  });

  it('should skip windows with fewer than 2 requests per pod without breaking or resetting the count', async () => {
    await feed(good(12), bad(22), bad(24, { requests: 3 }), bad(26), bad(28, { pods: 2, requests: 0, p95Ms: null }), bad(30));

    expect(stopAtBreakpoint).toHaveBeenCalledOnce();
  });

  it('should let empty windows neither break nor reset the count', async () => {
    const empty = (secs: number): LiveWindow => bad(secs, { requests: 0, failed: 0, p95Ms: null, p99Ms: null });

    await feed(good(12), bad(22), empty(24), bad(26), empty(28));

    expect(stopAtBreakpoint).not.toHaveBeenCalled();

    await feed(bad(30));

    expect(stopAtBreakpoint).toHaveBeenCalledOnce();
  });

  it('should judge the error rate from the failed and total requests', async () => {
    findUnique.mockResolvedValue(
      run({ items: [{ scenario: 'httpbin', profile: 'breakpoint', rate: 100, durationSec: 60, goals: { errorRate: 0.05 } }] })
    );

    await feed(good(12), window(22, { failed: 10 }), window(24, { failed: 10 }), window(26, { failed: 10 }));

    expect(stopAtBreakpoint).toHaveBeenCalledWith('r1', 'breakpoint: errorRate broke at about 50 req/s', { item: 0, rate: 50 });
  });

  it('should never stop a one-pod run, which k6 aborts itself', async () => {
    findUnique.mockResolvedValue(run({ pods: 1 }));

    await feed(good(12), bad(22), bad(24), bad(26), bad(28));

    expect(stopAtBreakpoint).not.toHaveBeenCalled();
  });

  it('should never stop an item that is not a breakpoint, nor judge the whole-run windows', async () => {
    findUnique.mockResolvedValue(
      run({
        items: [
          { scenario: 'httpbin', profile: 'load', rate: 100, durationSec: 60, goals: { p95Ms: 300 } },
          { scenario: 'httpbin', profile: 'breakpoint', rate: 100, durationSec: 60, goals: { p95Ms: 300 } },
        ],
      })
    );

    await feed(good(12), bad(22), bad(24), bad(26), bad(28, { item: null }), bad(30, { item: null }), bad(32, { item: null }));

    expect(stopAtBreakpoint).not.toHaveBeenCalled();
  });

  it('should judge each breakpoint item on its own windows', async () => {
    findUnique.mockResolvedValue(
      run({
        items: [
          { scenario: 'httpbin', profile: 'breakpoint', rate: 100, durationSec: 60, goals: { p95Ms: 300 } },
          { scenario: 'httpbin', profile: 'breakpoint', rate: 100, durationSec: 60, goals: { p95Ms: 300 } },
        ],
      })
    );

    await feed(good(12), window(12, { item: 1 }), bad(22), bad(24), bad(26, { item: 1 }), good(28));

    expect(stopAtBreakpoint).not.toHaveBeenCalled();
  });

  it('should stop a run once, however many windows follow', async () => {
    await feed(good(12), bad(22), bad(24), bad(26), bad(28), bad(30), bad(32));

    expect(stopAtBreakpoint).toHaveBeenCalledOnce();
  });

  it('should try again on the next breaking window when the stop failed', async () => {
    stopAtBreakpoint.mockRejectedValueOnce(new Error('db down'));

    await feed(good(12), bad(22), bad(24), bad(26));
    await feed(bad(28));

    expect(stopAtBreakpoint).toHaveBeenCalledTimes(2);
  });

  it('should leave a run that is not known alone', async () => {
    findUnique.mockResolvedValue(null);

    await feed(good(12), bad(22), bad(24), bad(26));

    expect(stopAtBreakpoint).not.toHaveBeenCalled();
  });

  it('should forget a run when it ends, so its state does not pile up', async () => {
    await feed(good(12));
    listener('r1', { type: 'end' });
    await feed(good(12));

    expect(findUnique).toHaveBeenCalledTimes(2);
  });

  it('should ignore status messages', () => {
    listener('r1', { type: 'status', pod: 0, message: 'x' });

    expect(findUnique).not.toHaveBeenCalled();
  });
});
