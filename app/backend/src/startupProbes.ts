import { kubeErrorMessage, type KubeClient } from '@src/kube/kubeClient';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import { RUN_ID_LABEL } from '@src/runs/models/jobSpec';

const MAX_REASON_LENGTH = 200;

const dbErrorMessage = (err: unknown): string => {
  const message = err instanceof Error ? err.message : String(err);
  const last = message
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .pop();
  return last?.slice(0, MAX_REASON_LENGTH) ?? 'unknown error';
};

async function checkDependencies(prisma: PrismaClient, kube: KubeClient): Promise<void> {
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch (err) {
    throw new Error(`database unreachable: ${dbErrorMessage(err)}`);
  }
  try {
    await kube.listJobs(RUN_ID_LABEL);
  } catch (err) {
    throw new Error(`kubernetes unreachable: ${kubeErrorMessage(err)}`);
  }
}

export { checkDependencies };
