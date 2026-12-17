import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { loadAppConfig } from '@common/appConfig';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import { UploadManager } from '../../../src/results/models/uploadManager';

const config = loadAppConfig(path.resolve('tests/fixtures/app.test.yaml'), process.env);
const BUDGET = config.results.requestsBudgetMb * 1_048_576;
const RUN = '00000000-0000-4000-8000-000000000001';

const sleep = async (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function setup(state = 'running', storedBytes = 0, existing: { gzip: Buffer; size: number; lines: number; createdAt: Date } | null = null) {
  const calls: string[] = [];
  const tx = {
    $queryRaw: vi.fn(async () => {
      calls.push('lock');
      return Promise.resolve([{ state }]);
    }),
  };
  const artifact = {
    upsert: vi.fn(async () => {
      calls.push('upsert');
      await sleep(20);
      calls.push('upserted');
    }),
    deleteMany: vi.fn(async () => Promise.resolve(calls.push('delete'))),
    findUnique: vi.fn(async () => Promise.resolve(existing)),
    update: vi.fn(async () => Promise.resolve(calls.push('restore'))),
    // eslint-disable-next-line @typescript-eslint/naming-convention -- Prisma names an aggregate after its operator
    aggregate: vi.fn(async () => Promise.resolve({ _sum: { size: storedBytes } })),
  };
  const run = { updateMany: vi.fn(async () => Promise.resolve(calls.push('refused'))) };
  const pod = {
    upsert: vi.fn<(args: unknown) => Promise<number>>(async () => Promise.resolve(calls.push('upsert'))),
    deleteMany: vi.fn(async () => Promise.resolve(calls.push('delete'))),
  };
  const $transaction = vi.fn(async (fn: (t: unknown) => Promise<void>, ...options: unknown[]) => {
    calls.push(options.length > 0 ? 'tx' : 'tx-default');
    await fn({ ...tx, runArtifact: artifact });
  });
  const prisma = { runArtifact: artifact, runPod: pod, run, $transaction };
  return { manager: new UploadManager(prisma as unknown as PrismaClient, config), calls, artifact, $transaction, pod, run };
}

describe('UploadManager', () => {
  it('should write the artifact before it takes the run lock', async () => {
    const { manager, calls } = setup();

    await manager.storeArtifact(RUN, 0, 'samples', gzipSync('x'));

    expect(calls).toEqual(['upsert', 'upserted', 'tx', 'lock']);
  });

  it('should write the exit code before it takes the run lock', async () => {
    const { manager, calls } = setup();

    await manager.completePod(RUN, 0, 0);

    expect(calls).toEqual(['upsert', 'tx', 'lock']);
  });

  it('should store the memory numbers as bigints, also when they pass 2^31', async () => {
    const { manager, pod } = setup();

    await manager.completePod(RUN, 0, 137, { peak: 3_000_000_000, limit: 4_294_967_296 });

    expect(pod.upsert.mock.calls[0]?.[0]).toMatchObject({ create: { memoryPeakBytes: 3_000_000_000n, memoryLimitBytes: 4_294_967_296n } });
  });

  it('should store null for a memory number the pod did not send', async () => {
    const { manager, pod } = setup();

    await manager.completePod(RUN, 0, 0, { peak: 7 });

    expect(pod.upsert.mock.calls[0]?.[0]).toMatchObject({ update: { memoryPeakBytes: 7n, memoryLimitBytes: null } });
  });

  it('should store the highest VU count, and null when the pod sent none', async () => {
    const { manager, pod } = setup();

    await manager.completePod(RUN, 0, 0, { vusMax: 94 });
    await manager.completePod(RUN, 0, 0);

    expect(pod.upsert.mock.calls[0]?.[0]).toMatchObject({ create: { vusMax: 94 } });
    expect(pod.upsert.mock.calls[1]?.[0]).toMatchObject({ create: { vusMax: null } });
  });

  it('should remove the artifact and answer 409 when the run ended meanwhile', async () => {
    const { manager, calls } = setup('passed');

    await expect(manager.storeArtifact(RUN, 0, 'samples', gzipSync('x'))).rejects.toMatchObject({ status: 409 });

    expect(calls).toEqual(['upsert', 'upserted', 'tx', 'lock', 'delete']);
  });

  it('should remove the exit code and answer 409 when the run ended meanwhile', async () => {
    const { manager, calls } = setup('failed');

    await expect(manager.completePod(RUN, 0, 0)).rejects.toMatchObject({ status: 409 });

    expect(calls).toEqual(['upsert', 'tx', 'lock', 'delete']);
  });

  it('should remove the artifact and answer 409 when the lock wait times out', async () => {
    const { manager, artifact, $transaction } = setup();
    $transaction.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'P2028' }));

    await expect(manager.storeArtifact(RUN, 0, 'samples', gzipSync('x'))).rejects.toMatchObject({
      status: 409,
      message: `run ${RUN} is ending; try again`,
    });

    expect(artifact.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('should not fail an upload whose write takes longer than the default transaction timeout', async () => {
    vi.useFakeTimers();
    try {
      const { manager, artifact, $transaction } = setup();
      artifact.upsert.mockImplementationOnce(async () => sleep(6000));

      const stored = manager.storeArtifact(RUN, 0, 'samples', gzipSync('x'));
      await vi.advanceTimersByTimeAsync(6000);

      await expect(stored).resolves.toBeUndefined();
      expect($transaction).toHaveBeenCalledWith(expect.any(Function), {
        maxWait: expect.any(Number) as number,
        timeout: expect.any(Number) as number,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  describe('request log parts', () => {
    const lines = gzipSync('{"a":1}\n');

    it('should upsert a part under its own key with its line count', async () => {
      const { manager, artifact } = setup();

      await manager.storeRequestsPart(RUN, 2, 3, 1, lines);

      expect((artifact.upsert.mock.calls as unknown[][])[0]?.[0]).toMatchObject({
        // eslint-disable-next-line @typescript-eslint/naming-convention -- Prisma names a compound key after its fields
        where: { runId_pod_kind_part: { runId: RUN, pod: 2, kind: 'requests', part: 3 } },
        create: { pod: 2, kind: 'requests', part: 3, lines: 1, size: lines.length },
      });
    });

    it('should refuse a part that is not gzip with 400', async () => {
      const { manager, artifact } = setup();

      await expect(manager.storeRequestsPart(RUN, 0, 0, 1, Buffer.from('plain'))).rejects.toMatchObject({ status: 400 });

      expect(artifact.upsert).not.toHaveBeenCalled();
    });

    it('should refuse with 413 before the body when the declared size passes the budget, and count the refusal', async () => {
      const { manager, run } = setup('running', BUDGET - 10);

      await expect(manager.checkRequestsBudget(RUN, 0, 0, 11)).rejects.toMatchObject({ status: 413 });

      expect(run.updateMany).toHaveBeenCalledWith({ where: { id: RUN }, data: { requestsRefused: { increment: 1 } } });
    });

    it('should accept a declared size that reaches the budget exactly', async () => {
      const { manager, run } = setup('running', BUDGET - 10);

      await expect(manager.checkRequestsBudget(RUN, 0, 0, 10)).resolves.toBeUndefined();

      expect(run.updateMany).not.toHaveBeenCalled();
    });

    it('should undo the part, count the refusal and answer 413 when the stored total passes the budget at confirm', async () => {
      const { manager, calls } = setup('running', BUDGET + 1);

      await expect(manager.storeRequestsPart(RUN, 0, 0, 1, lines)).rejects.toMatchObject({ status: 413 });

      expect(calls).toEqual(['upsert', 'upserted', 'tx', 'lock', 'delete', 'refused']);
    });

    describe('replacing a stored part', () => {
      const old = { gzip: gzipSync('old\n'), size: 100, lines: 7, createdAt: new Date(0) };

      it('should put the old part back, not delete it, when the replacement is refused for the budget', async () => {
        const { manager, artifact, calls } = setup('running', BUDGET + 1, old);

        await expect(manager.storeRequestsPart(RUN, 0, 0, 1, lines)).rejects.toMatchObject({ status: 413 });

        expect(calls).toEqual(['upsert', 'upserted', 'tx', 'lock', 'restore', 'refused']);
        expect((artifact.update.mock.calls as unknown[][])[0]?.[0]).toMatchObject({ data: old });
        expect(artifact.deleteMany).not.toHaveBeenCalled();
      });

      it('should put the old part back when the run ended meanwhile', async () => {
        const { manager, artifact, calls } = setup('passed', 0, old);

        await expect(manager.storeRequestsPart(RUN, 0, 0, 1, lines)).rejects.toMatchObject({ status: 409 });

        expect(calls).toEqual(['upsert', 'upserted', 'tx', 'lock', 'restore']);
        expect(artifact.deleteMany).not.toHaveBeenCalled();
      });

      it('should not count the stored part in the declared-size check, so a same-size replacement near the limit is accepted', async () => {
        const { manager, run } = setup('running', BUDGET, { ...old, size: 50 });

        await expect(manager.checkRequestsBudget(RUN, 0, 0, 50)).resolves.toBeUndefined();
        await expect(manager.checkRequestsBudget(RUN, 0, 0, 51)).rejects.toMatchObject({ status: 413 });

        expect(run.updateMany).toHaveBeenCalledTimes(1);
      });
    });

    it('should not count a refusal for a run that ended meanwhile', async () => {
      const { manager, run } = setup('passed');

      await expect(manager.storeRequestsPart(RUN, 0, 0, 1, lines)).rejects.toMatchObject({ status: 409 });

      expect(run.updateMany).not.toHaveBeenCalled();
    });
  });
});
