import { ApiException } from '@kubernetes/client-node';
import { describe, it, expect, vi } from 'vitest';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import { checkDependencies } from '@src/startupProbes';
import { FakeKubeClient } from '@tests/helpers/fakeKubeClient';

const prismaStub = (query: ReturnType<typeof vi.fn>): PrismaClient => ({ $queryRaw: query }) as unknown as PrismaClient;

describe('checkDependencies', () => {
  it('should pass when the database and Kubernetes answer', async () => {
    const query = vi.fn().mockResolvedValue([{ '?column?': 1 }]);
    const kube = new FakeKubeClient();
    const listJobs = vi.spyOn(kube, 'listJobs');

    await expect(checkDependencies(prismaStub(query), kube)).resolves.toBeUndefined();
    expect(listJobs).toHaveBeenCalledWith('restless/run-id');
  });

  it('should name the database when it is unreachable, and not probe Kubernetes', async () => {
    const kube = new FakeKubeClient();
    const listJobs = vi.spyOn(kube, 'listJobs');

    await expect(checkDependencies(prismaStub(vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:5432'))), kube)).rejects.toThrow(
      'database unreachable: connect ECONNREFUSED 127.0.0.1:5432'
    );
    expect(listJobs).not.toHaveBeenCalled();
  });

  it('should show the last line of a multi-line Prisma error, capped at 200 characters', async () => {
    const prismaError = new Error(
      '\nInvalid `prisma.$queryRaw()` invocation:\n\n\nRaw query failed. Code: `N/A`. Message: `Database not reachable: h:1`'
    );

    await expect(checkDependencies(prismaStub(vi.fn().mockRejectedValue(prismaError)), new FakeKubeClient())).rejects.toThrow(
      'database unreachable: Raw query failed. Code: `N/A`. Message: `Database not reachable: h:1`'
    );
    await expect(checkDependencies(prismaStub(vi.fn().mockRejectedValue(new Error(`x${'y'.repeat(300)}`))), new FakeKubeClient())).rejects.toThrow(
      `database unreachable: x${'y'.repeat(199)}`
    );
    await expect(checkDependencies(prismaStub(vi.fn().mockRejectedValue(new Error('\n  \n'))), new FakeKubeClient())).rejects.toThrow(
      'database unreachable: unknown error'
    );
  });

  it('should name Kubernetes when it is unreachable, without the response headers', async () => {
    const kube = new FakeKubeClient();
    vi.spyOn(kube, 'listJobs').mockRejectedValue(
      new ApiException(403, 'Unknown API Status Code!', '{"kind":"Status","message":"jobs.batch is forbidden"}', { authorization: 'Bearer secret' })
    );

    const result = checkDependencies(prismaStub(vi.fn().mockResolvedValue([])), kube);

    await expect(result).rejects.toThrow('kubernetes unreachable: HTTP 403: jobs.batch is forbidden');
    await expect(result).rejects.not.toThrow(/secret/);
  });
});
