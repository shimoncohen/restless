import path from 'node:path';
import type { V1Job } from '@kubernetes/client-node';
import type { Logger } from 'pino';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { loadAppConfig } from '@common/appConfig';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import type { KubeClient } from '@src/kube/kubeClient';
import type { LiveRelay } from '@src/live/models/liveRelay';
import type { Collector } from '@src/results/models/collector';
import type { ServiceMetrics } from '@src/results/models/serviceMetrics';
import { RunWatcher } from '@src/runs/models/runWatcher';

const config = loadAppConfig(path.resolve('tests/fixtures/app.test.yaml'), process.env);
const POLL_MS = config.kubernetes.pollIntervalSec * 1000;

const collector = (): Collector =>
  ({ collectRuns: vi.fn().mockResolvedValue(undefined), prune: vi.fn().mockResolvedValue(undefined) }) as unknown as Collector;

const metrics = (): ServiceMetrics =>
  ({ copyDue: vi.fn().mockResolvedValue(undefined), start: vi.fn(), stop: vi.fn().mockResolvedValue(undefined) }) as unknown as ServiceMetrics;

const live = (): LiveRelay => ({ track: vi.fn(), sync: vi.fn() }) as unknown as LiveRelay;

// Starting and inside the grace period: each tick lists Jobs and changes nothing.
const activeRun = { id: 'a', state: 'starting', pods: 1, createdAt: new Date(), startedAt: null, stopRequestedAt: null };

function setup(): { watcher: RunWatcher; listJobs: ReturnType<typeof vi.fn>; logError: ReturnType<typeof vi.fn>; release: () => void } {
  let release = (): void => undefined;
  // Each listing hangs until the test releases it, so a tick lasts as long as the test wants.
  const listJobs = vi.fn(
    async () =>
      new Promise<V1Job[]>((resolve) => {
        release = (): void => resolve([]);
      })
  );
  const logError = vi.fn();
  const logger = { error: logError, info: vi.fn(), warn: vi.fn() } as unknown as Logger;
  const prisma = { run: { findMany: vi.fn().mockResolvedValue([activeRun]) } } as unknown as PrismaClient;
  const kube = { listJobs } as unknown as KubeClient;
  return {
    watcher: new RunWatcher(logger, prisma, kube, config, collector(), metrics(), live()),
    listJobs,
    logError,
    release: (): void => release(),
  };
}

describe('RunWatcher timer', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('should never start a tick while the previous one is still running', async () => {
    vi.useFakeTimers();
    const { watcher, listJobs, release } = setup();

    watcher.start();
    await vi.advanceTimersByTimeAsync(POLL_MS * 5);

    expect(listJobs).toHaveBeenCalledOnce();

    release();
    await vi.waitFor(() => expect(listJobs).toHaveBeenCalledTimes(2));
    release();
    await vi.advanceTimersByTimeAsync(POLL_MS);

    // The first tick swept and watched (two listings); the next one only watched.
    expect(listJobs).toHaveBeenCalledTimes(3);

    release();
    await watcher.stop();
  });

  it('should wait for the tick in progress when stopped, and schedule no more', async () => {
    vi.useFakeTimers();
    const { watcher, listJobs, release } = setup();
    watcher.start();
    await vi.advanceTimersByTimeAsync(0);

    let stopped = false;
    const stopping = watcher.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(stopped).toBe(false);

    release();
    await vi.waitFor(() => expect(listJobs).toHaveBeenCalledTimes(2));
    release();
    await stopping;
    await vi.advanceTimersByTimeAsync(POLL_MS * 5);

    expect(listJobs).toHaveBeenCalledTimes(2);
  });

  it('should log a failing watch and keep ticking', async () => {
    vi.useFakeTimers();
    const { watcher, listJobs, logError } = setup();
    listJobs.mockRejectedValue(new Error('kubernetes down'));

    watcher.start();
    await vi.advanceTimersByTimeAsync(POLL_MS * 2);

    expect(logError).toHaveBeenCalledWith({ msg: 'run watch failed', err: new Error('kubernetes down') });
    expect(listJobs.mock.calls.length).toBeGreaterThanOrEqual(3);

    await watcher.stop();
  });
});

describe('RunWatcher resilience', () => {
  const runOf = (id: string): typeof activeRun => ({ ...activeRun, id, state: 'starting' });
  const jobOf = (id: string): V1Job => ({ metadata: { name: `restless-${id}`, labels: { 'restless/run-id': id } }, status: { conditions: [] } });

  function build(runs: (typeof activeRun)[], jobs: V1Job[]) {
    const logError = vi.fn();
    const logger = { error: logError, info: vi.fn(), warn: vi.fn() } as unknown as Logger;
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = { run: { findMany: vi.fn().mockResolvedValue(runs), updateMany } } as unknown as PrismaClient;
    const kube = {
      listJobs: vi.fn().mockResolvedValue(jobs),
      listPods: vi.fn().mockResolvedValue([{ index: 0, phase: 'Running', containers: [] }]),
      deleteJob: vi.fn().mockResolvedValue(undefined),
    };
    const collecting = { collectRuns: vi.fn().mockResolvedValue(undefined), prune: vi.fn().mockResolvedValue(undefined) };
    const relay = { track: vi.fn(), sync: vi.fn() };
    const serviceMetrics = { copyDue: vi.fn().mockResolvedValue(undefined), start: vi.fn(), stop: vi.fn().mockResolvedValue(undefined) };
    return {
      relay,
      serviceMetrics,
      watcher: new RunWatcher(
        logger,
        prisma,
        kube as unknown as KubeClient,
        config,
        collecting as unknown as Collector,
        serviceMetrics as unknown as ServiceMetrics,
        relay as unknown as LiveRelay
      ),
      kube,
      updateMany,
      logError,
      collecting,
    };
  }

  it('should hand the live relay the running pods that have an address, and the ids of the active runs', async () => {
    const { watcher, kube, relay } = build([runOf('a')], [jobOf('a')]);
    kube.listPods.mockResolvedValue([
      { index: 0, phase: 'Running', podIP: '10.0.0.7', containers: [] },
      { index: 1, phase: 'Running', containers: [] },
      { index: 2, phase: 'Pending', podIP: '10.0.0.9', containers: [] },
      { phase: 'Running', podIP: '10.0.0.8', containers: [] },
    ]);

    await watcher.watch();

    expect(relay.track).toHaveBeenCalledWith('a', [{ index: 0, ip: '10.0.0.7' }]);
    expect(relay.sync).toHaveBeenCalledWith(new Set(['a']));
  });

  it('should tell the live relay that no run is active when there is none', async () => {
    const { watcher, relay } = build([], []);

    await watcher.watch();

    expect(relay.sync).toHaveBeenCalledWith(new Set());
  });

  it('should assess the other runs when listing pods for one run fails', async () => {
    const { watcher, kube, updateMany, logError } = build([runOf('a'), runOf('b')], [jobOf('a'), jobOf('b')]);
    kube.listPods.mockRejectedValueOnce(new Error('pods down'));

    await watcher.watch();

    expect(updateMany).toHaveBeenCalledOnce();
    expect(updateMany.mock.calls[0]?.[0]).toMatchObject({ where: { id: 'b' } });
    expect(logError).toHaveBeenCalledWith(expect.objectContaining({ runId: 'a' }));
  });

  it('should not log run running when no row matched', async () => {
    const { watcher, updateMany } = build([runOf('a')], [jobOf('a')]);
    updateMany.mockResolvedValue({ count: 0 });
    const info = (watcher as unknown as { logger: { info: ReturnType<typeof vi.fn> } }).logger.info;

    await watcher.watch();

    expect(info).not.toHaveBeenCalled();
  });

  it('should keep deleting orphan Jobs after one delete fails', async () => {
    const { watcher, kube, logError } = build([], [jobOf('x'), jobOf('y')]);
    kube.deleteJob.mockRejectedValueOnce(new Error('delete failed'));

    await watcher.sweep();

    expect(kube.deleteJob).toHaveBeenCalledTimes(2);
    expect(logError).toHaveBeenCalledWith(expect.objectContaining({ runId: 'x' }));
  });

  it('should delete orphan Jobs and log when pruning results fails', async () => {
    const { watcher, kube, collecting: c, logError } = build([], [jobOf('x')]);
    c.prune.mockRejectedValueOnce(new Error('prune failed'));

    await watcher.sweep();

    expect(kube.deleteJob).toHaveBeenCalledOnce();
    expect(logError).toHaveBeenCalledWith({ msg: 'pruning results failed', err: new Error('prune failed') });
  });

  it('should collect on every tick, prune on every sweep, and keep watching when collecting fails', async () => {
    const { watcher, collecting: c, logError } = build([], []);
    c.collectRuns.mockRejectedValueOnce(new Error('db down'));

    await watcher.tick();
    await watcher.tick();

    expect(c.collectRuns).toHaveBeenCalledTimes(2);
    expect(c.prune).toHaveBeenCalledOnce();
    expect(logError).toHaveBeenCalledWith({ msg: 'collecting results failed', err: new Error('db down') });
  });

  it('should not wait for a service metrics copy that hangs', async () => {
    const { watcher, serviceMetrics, collecting } = build([], []);
    serviceMetrics.copyDue.mockReturnValue(new Promise(() => undefined));

    await watcher.tick();

    expect(serviceMetrics.copyDue).not.toHaveBeenCalled();
    expect(collecting.collectRuns).toHaveBeenCalledOnce();
  });

  it('should start and stop the service metrics copying with the watch', async () => {
    const { watcher, serviceMetrics } = build([], []);

    watcher.start();
    await watcher.stop();

    expect(serviceMetrics.start).toHaveBeenCalledOnce();
    expect(serviceMetrics.stop).toHaveBeenCalledOnce();
  });

  it('should still collect when Kubernetes cannot be listed', async () => {
    const { watcher, kube, collecting: c, logError } = build([runOf('a')], []);
    kube.listJobs.mockRejectedValue(new Error('kubernetes down'));

    await watcher.tick();

    expect(c.collectRuns).toHaveBeenCalledOnce();
    expect(logError).toHaveBeenCalledWith({ msg: 'run watch failed', err: new Error('kubernetes down') });
  });

  it('should still watch and schedule the next sweep when the sweep fails', async () => {
    const { watcher, kube, logError } = build([runOf('a')], [jobOf('a')]);
    const sweep = vi.spyOn(watcher, 'sweep').mockRejectedValue(new Error('sweep broke'));
    const watch = vi.spyOn(watcher, 'watch');

    await watcher.tick();
    await watcher.tick();

    expect(logError).toHaveBeenCalledWith({ msg: 'run sweep failed', err: new Error('sweep broke') });
    expect(watch).toHaveBeenCalledTimes(2);
    expect(sweep).toHaveBeenCalledOnce();
    expect(kube.listPods).toHaveBeenCalled();
  });
});
