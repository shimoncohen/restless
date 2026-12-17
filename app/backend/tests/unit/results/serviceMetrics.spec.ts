import path from 'node:path';
import type { Logger } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadAppConfig } from '@common/appConfig';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import type { KubeClient } from '@src/kube/kubeClient';
import { ServiceMetrics } from '@src/results/models/serviceMetrics';

const config = loadAppConfig(path.resolve('tests/fixtures/app.test.yaml'), process.env);
const POLL_MS = config.kubernetes.pollIntervalSec * 1000;

describe('ServiceMetrics timer', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('should not start a copy while the previous one is still waiting on Prometheus', async () => {
    vi.useFakeTimers();
    let release = (): void => undefined;
    const findMany = vi.fn(
      async () =>
        new Promise<never[]>((resolve) => {
          release = (): void => resolve([]);
        })
    );
    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() } as unknown as Logger;
    const metrics = new ServiceMetrics(logger, { run: { findMany } } as unknown as PrismaClient, config, {} as KubeClient);

    metrics.start();
    await vi.advanceTimersByTimeAsync(POLL_MS * 5);

    expect(findMany).toHaveBeenCalledOnce();

    release();
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(findMany).toHaveBeenCalledTimes(2);

    release();
    await metrics.stop();
  });

  it('should keep copying after a pass fails', async () => {
    vi.useFakeTimers();
    const findMany = vi.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValue([]);
    const error = vi.fn();
    const logger = { error, warn: vi.fn(), info: vi.fn() } as unknown as Logger;
    const metrics = new ServiceMetrics(logger, { run: { findMany } } as unknown as PrismaClient, config, {} as KubeClient);

    metrics.start();
    await vi.advanceTimersByTimeAsync(POLL_MS * 2);
    await metrics.stop();

    expect(findMany.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(error).toHaveBeenCalledWith({ msg: 'copying service metrics failed', err: new Error('db down') });
  });
});
