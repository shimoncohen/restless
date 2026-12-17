import path from 'node:path';
import { pino } from 'pino';
import { StatusCodes } from 'http-status-codes';
import { ApiException } from '@kubernetes/client-node';
import type { Logger } from 'pino';
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { loadAppConfig } from '@common/appConfig';
import { HttpStatusError } from '@common/errors';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import { RunManager } from '@src/runs/models/runManager';
import type { RunRequest } from '@src/runs/models/planning';
import { ScenarioSource } from '@src/scenarios/scenarioSource';
import { FakeKubeClient } from '@tests/helpers/fakeKubeClient';

const config = loadAppConfig(path.resolve('tests/fixtures/app.test.yaml'), process.env);

const request: RunRequest = {
  environment: 'dev',
  items: [{ scenario: 'httpbin', profile: 'load', rate: 50, durationSec: 60 }],
  targets: { httpbin: 'http://httpbin.test' },
  startedBy: 'unit test',
};

const noRuns = vi.fn().mockResolvedValue([]);

describe('RunManager.createRun', () => {
  let scenarios: ScenarioSource;

  beforeAll(async () => {
    scenarios = await ScenarioSource.load(config.scenariosDir);
  });

  const manager = async (transaction: ReturnType<typeof vi.fn>): Promise<{ manager: RunManager; kube: FakeKubeClient }> => {
    const kube = new FakeKubeClient();
    const prisma = { $transaction: transaction, run: { findMany: noRuns } } as unknown as PrismaClient;
    return Promise.resolve({ manager: new RunManager(pino({ enabled: false }), prisma, kube, config, scenarios), kube });
  };

  describe('picked items of a source', () => {
    const picked: RunRequest = {
      ...request,
      items: [{ scenario: 'deliveries-api-writes', profile: 'load', rate: 5, durationSec: 60, values: { zone: ['a'] } }],
      targets: { 'deliveries-api-writes': 'http://httpbin.test', 'zones-api': 'http://127.0.0.1:1' },
    };

    it('should read the source for a new run, and answer 502 when it cannot', async () => {
      const transaction = vi.fn();
      const { manager: m } = await manager(transaction);

      await expect(m.createRun(picked)).rejects.toMatchObject({ status: StatusCodes.BAD_GATEWAY });
      expect(transaction).not.toHaveBeenCalled();
    });

    it('should read the source again for a restart, and answer 502 when it cannot', async () => {
      const transaction = vi.fn();
      const { manager: m } = await manager(transaction);

      await expect(m.createRun(picked, 'old')).rejects.toMatchObject({ status: StatusCodes.BAD_GATEWAY });
      expect(transaction).not.toHaveBeenCalled();
    });
  });

  it('should refuse a guard failure before touching the database or Kubernetes', async () => {
    const transaction = vi.fn();
    const { manager: m, kube } = await manager(transaction);

    await expect(m.createRun({ ...request, environment: 'qa' })).rejects.toMatchObject({ status: StatusCodes.BAD_REQUEST });
    expect(transaction).not.toHaveBeenCalled();
    expect(kube.jobs.size).toBe(0);
  });

  it('should create no Job when admission refuses the run', async () => {
    const transaction = vi.fn().mockRejectedValue(new HttpStatusError(StatusCodes.CONFLICT, 'target host httpbin.test is in use by run x'));
    const { manager: m, kube } = await manager(transaction);

    await expect(m.createRun(request)).rejects.toMatchObject({ status: StatusCodes.CONFLICT });
    expect(transaction).toHaveBeenCalledOnce();
    expect(kube.jobs.size).toBe(0);
  });

  describe('when Job creation fails', () => {
    const failing = (
      transaction: ReturnType<typeof vi.fn>
    ): { manager: RunManager; kube: FakeKubeClient; logger: { error: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn> } } => {
      const kube = new FakeKubeClient();
      const logger = { error: vi.fn(), info: vi.fn(), warn: vi.fn() };
      const prisma = {
        $transaction: transaction,
        run: { findMany: noRuns, updateMany: vi.fn() },
        targetLock: { deleteMany: vi.fn() },
        runSetup: { deleteMany: vi.fn() },
      } as unknown as PrismaClient;
      return { manager: new RunManager(logger as unknown as Logger, prisma, kube, config, scenarios), kube, logger };
    };

    const refusal = async (m: RunManager): Promise<HttpStatusError> => {
      try {
        await m.createRun(request);
      } catch (err) {
        return err as HttpStatusError;
      }
      throw new Error('expected createRun to fail');
    };

    const storeThenFail = (kube: FakeKubeClient): void => {
      vi.spyOn(kube, 'createJob').mockImplementation(async (job) => {
        kube.jobs.set(job.metadata?.name ?? '', job);
        return Promise.reject(new ApiException(500, 'x', '{"message":"timeout"}', {}));
      });
    };

    it('should delete a Job the failed create left behind, record the error and answer 502', async () => {
      const transaction = vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce([{ count: 1 }, { count: 1 }]);
      const { manager: m, kube } = failing(transaction);
      storeThenFail(kube);

      const err = await refusal(m);

      expect(err.status).toBe(StatusCodes.BAD_GATEWAY);
      expect(err.message).toContain('HTTP 500: timeout');
      expect(kube.jobs.size).toBe(0);
      expect(kube.deleted.map((d) => d.gracePeriodSeconds)).toEqual([0]);
      expect(transaction).toHaveBeenCalledTimes(2);
    });

    it('should still answer 502 and log the run id when recording the failure fails', async () => {
      const transaction = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('db down'));
      const { manager: m, kube, logger } = failing(transaction);
      storeThenFail(kube);

      const err = await refusal(m);

      expect(err.status).toBe(StatusCodes.BAD_GATEWAY);
      expect(err.message).toContain('job creation failed');

      const [entry] = logger.error.mock.calls[0] as [{ msg: string; runId: string }];

      expect(entry.msg).toBe(`run ${entry.runId}: could not record job creation failure`);
    });

    it('should log a failing cleanup delete with the run id and still answer 502', async () => {
      const {
        manager: m,
        kube,
        logger,
      } = failing(
        vi
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockResolvedValueOnce([{ count: 1 }, { count: 1 }])
      );
      kube.createError = new Error('refused');
      const deleteError = new Error('also down');
      vi.spyOn(kube, 'deleteJob').mockRejectedValue(deleteError);

      await expect(m.createRun(request)).rejects.toMatchObject({ status: StatusCodes.BAD_GATEWAY });

      expect(logger.error).toHaveBeenCalledWith({
        msg: 'could not delete job of failed start',
        runId: expect.any(String) as string,
        err: deleteError,
      });
    });
  });

  it('should bound the admission transaction explicitly and log the run id once the Job exists', async () => {
    const transaction = vi.fn().mockResolvedValue(undefined);
    const logger = { error: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const prisma = { $transaction: transaction, run: { findMany: noRuns, findUnique: vi.fn().mockResolvedValue(null) } } as unknown as PrismaClient;
    const kube = new FakeKubeClient();

    await expect(new RunManager(logger as unknown as Logger, prisma, kube, config, scenarios).createRun(request)).rejects.toMatchObject({
      status: StatusCodes.NOT_FOUND,
    });
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), { maxWait: 10_000, timeout: 10_000 });

    const [entry] = logger.info.mock.calls[0] as [{ msg: string; runId: string }];

    expect(entry.msg).toBe('run started');
    expect(entry.runId).toMatch(/^[0-9a-f-]{36}$/);
    expect(kube.jobs.size).toBe(1);
  });

  it('should delete the Job and answer 502 when the upload Secret cannot be created', async () => {
    const transaction = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce([{ count: 1 }, { count: 1 }]);
    const prisma = { $transaction: transaction, run: { findMany: noRuns } } as unknown as PrismaClient;
    const kube = new FakeKubeClient();
    vi.spyOn(kube, 'createSecret').mockRejectedValue(new ApiException(403, 'x', '{"message":"secrets is forbidden"}', {}));

    await expect(new RunManager(pino({ enabled: false }), prisma, kube, config, scenarios).createRun(request)).rejects.toMatchObject({
      status: StatusCodes.BAD_GATEWAY,
      message: expect.stringContaining('HTTP 403: secrets is forbidden') as string,
    });
    expect(kube.jobs.size).toBe(0);
  });

  it('should delete the Job, end the run as error with its locks released and not leak the token when the Job cannot be resumed', async () => {
    const transaction = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce([{ count: 1 }, { count: 1 }]);
    const updateMany = vi.fn();
    const deleteMany = vi.fn();
    const prisma = {
      $transaction: transaction,
      run: { findMany: noRuns, updateMany },
      targetLock: { deleteMany },
      runSetup: { deleteMany: vi.fn() },
    } as unknown as PrismaClient;
    const kube = new FakeKubeClient();
    vi.spyOn(kube, 'resumeJob').mockRejectedValue(new ApiException(500, 'x', '{"message":"resume timed out"}', {}));

    const failure = await new RunManager(pino({ enabled: false }), prisma, kube, config, scenarios).createRun(request).then(
      () => {
        throw new Error('expected createRun to fail');
      },
      (e: unknown) => e as HttpStatusError
    );

    const token = [...kube.secrets.values()][0]?.stringData?.token ?? '';

    expect(token).not.toBe('');
    expect(failure).toMatchObject({ status: StatusCodes.BAD_GATEWAY, message: expect.stringContaining('HTTP 500: resume timed out') as string });
    expect(failure.message).not.toContain(token);
    expect(kube.jobs.size).toBe(0);
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: 'error' }) as object }));
    expect(deleteMany).toHaveBeenCalledOnce();
  });
});

describe('RunManager.stopRun and restartRun', () => {
  const activeRow = {
    id: 'old',
    environment: 'dev',
    state: 'running',
    startedBy: 'unit test',
    image: 'img',
    pods: 1,
    peakRate: 50,
    targets: { httpbin: 'http://httpbin.test/' },
    overall: null,
    safety: { errorRate: 0.2, p99Ms: 5000 },
    reason: null,
    exitCodes: null,
    oomKilledPods: [],
    podResults: [],
    restartedFrom: null,
    stopRequestedAt: null,
    createdAt: new Date(),
    startedAt: null,
    endedAt: null,
    items: [{ scenario: 'httpbin', profile: 'load', rate: 50, durationSec: 60, goals: null }],
  };

  const build = async (): Promise<{
    manager: RunManager;
    kube: FakeKubeClient;
    prisma: {
      $transaction: ReturnType<typeof vi.fn>;
      run: { findMany: ReturnType<typeof vi.fn>; findUnique: ReturnType<typeof vi.fn>; updateMany: ReturnType<typeof vi.fn> };
    };
    logger: { error: ReturnType<typeof vi.fn> };
  }> => {
    const kube = new FakeKubeClient();
    const logger = { error: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const prisma = {
      $transaction: vi.fn(),
      run: { findMany: noRuns, findUnique: vi.fn().mockResolvedValue(activeRow), updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    };
    const scenarios = await ScenarioSource.load(config.scenariosDir);
    const manager = new RunManager(logger as unknown as Logger, prisma as unknown as PrismaClient, kube, config, scenarios);
    return { manager, kube, prisma, logger };
  };

  it('should still accept a stop when the Job delete fails, and log it for the watcher to retry', async () => {
    const { manager: m, kube, logger } = await build();
    const deleteError = new Error('kubernetes down');
    vi.spyOn(kube, 'deleteJob').mockRejectedValue(deleteError);

    await expect(m.stopRun('old')).resolves.toMatchObject({ id: 'old' });
    expect(logger.error).toHaveBeenCalledWith({ msg: 'could not delete job of stopped run; the watcher retries', runId: 'old', err: deleteError });
  });

  it('should return the run and log when deleting the Job of a run stopped during start fails', async () => {
    const { manager: m, kube, prisma, logger } = await build();
    prisma.$transaction.mockResolvedValue(undefined);
    const ended = { ...activeRow, state: 'aborted' };
    (prisma.run as { findUnique: ReturnType<typeof vi.fn> }).findUnique.mockResolvedValue(ended);
    const deleteError = new Error('kubernetes down');
    vi.spyOn(kube, 'deleteJob').mockRejectedValue(deleteError);

    await expect(m.createRun(request)).resolves.toMatchObject({ state: 'aborted' });
    expect(logger.error).toHaveBeenCalledWith({
      msg: 'could not delete job of run stopped during start; the sweep retries',
      runId: expect.any(String) as string,
      err: deleteError,
    });
  });

  it('should refuse a restart with the wrong number of rates before admitting anything', async () => {
    const { manager: m, kube, prisma } = await build();

    await expect(m.restartRun('old', { rates: [10, 20] })).rejects.toMatchObject({ status: StatusCodes.BAD_REQUEST });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.run.updateMany).not.toHaveBeenCalled();
    expect(kube.deleted).toEqual([]);
  });

  it('should refuse a restart when a guard refuses the new rate, before admitting anything', async () => {
    const { manager: m, kube, prisma } = await build();

    await expect(m.restartRun('old', { rates: [600] })).rejects.toMatchObject({
      status: StatusCodes.BAD_REQUEST,
      message: expect.stringContaining('peak rate 600') as string,
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.run.updateMany).not.toHaveBeenCalled();
    expect(kube.deleted).toEqual([]);
  });
});
