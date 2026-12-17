import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { loadAppConfig } from '@common/appConfig';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import { Handoff } from '@src/results/models/handoff';
import { UploadManager } from '@src/results/models/uploadManager';

const config = loadAppConfig(path.resolve('tests/fixtures/app.test.yaml'), process.env);
const RUN = '00000000-0000-4000-8000-000000000001';
const foreignKeyViolation = Object.assign(new Error('Foreign key constraint violated'), { code: 'P2003' });

// The run row is deleted after the request passed authorization.
function deletedRun(): Handoff {
  const prisma = {
    run: { findUnique: vi.fn().mockResolvedValue(null) },
    runSetup: { create: vi.fn().mockRejectedValue(foreignKeyViolation), deleteMany: vi.fn() },
    runPodLoadDone: { createMany: vi.fn().mockRejectedValue(foreignKeyViolation), deleteMany: vi.fn() },
  } as unknown as PrismaClient;
  return new Handoff(prisma, new UploadManager(prisma, config));
}

describe('Handoff', () => {
  describe('for a run deleted after authorization', () => {
    it('should answer 409 to the load-done poll', async () => {
      await expect(deletedRun().loadDone(RUN, 0)).rejects.toMatchObject({ status: 409, message: `run ${RUN} has already ended` });
    });

    it('should answer 409 to a load done report', async () => {
      await expect(deletedRun().storeLoadDone(RUN, 1)).rejects.toMatchObject({ status: 409, message: `run ${RUN} has already ended` });
    });

    it('should answer 409 to setup data', async () => {
      await expect(deletedRun().storeSetup(RUN, 0, { data: 1 })).rejects.toMatchObject({ status: 409, message: `run ${RUN} has already ended` });
    });
  });
});
