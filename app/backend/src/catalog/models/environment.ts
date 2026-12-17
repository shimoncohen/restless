import { StatusCodes } from 'http-status-codes';
import type { AppConfig, EnvironmentConfig } from '@common/appConfig';
import { HttpStatusError } from '@common/errors';
import type { Prisma, PrismaClient } from '@src/db/prisma/generated/client/client';

function findEnvironment(config: AppConfig, name: string): EnvironmentConfig {
  const environment = config.environments.find((e) => e.name === name);
  if (!environment) throw new HttpStatusError(StatusCodes.NOT_FOUND, `environment ${name} not found`);
  return environment;
}

function apiKey(environment: string, name: string): Prisma.ApiWhereUniqueInput {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- Prisma names a compound key after its fields
  return { environment_name: { environment, name } };
}

function instanceKey(apiId: number, name: string): Prisma.ApiInstanceWhereUniqueInput {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- Prisma names a compound key after its fields
  return { apiId_name: { apiId, name } };
}

/** When the last successful scan of each namespace of the environment started. */
async function lastScans(prisma: PrismaClient, environment: string): Promise<Map<string, Date>> {
  const rows = await prisma.namespaceScan.findMany({ where: { environment }, select: { namespace: true, scannedAt: true } });
  return new Map(rows.map((r) => [r.namespace, r.scannedAt]));
}

export { findEnvironment, apiKey, instanceKey, lastScans };
