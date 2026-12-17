import { PrismaPg } from '@prisma/adapter-pg';
import type { PoolConfig } from 'pg';
import type { AppConfig } from '@common/appConfig';
import { PrismaClient } from './prisma/generated/client/client';

// pg waits forever by default, so an unreachable host would hang startup instead of failing it.
const poolConfig = ({ username, schema: _schema, ...pool }: AppConfig['db']): PoolConfig => ({
  ...pool,
  user: username,
  connectionTimeoutMillis: 5000,
});

function createPrismaClient(db: AppConfig['db']): PrismaClient {
  return new PrismaClient({ adapter: new PrismaPg(poolConfig(db), { schema: db.schema }) });
}

const databaseUrl = (db: AppConfig['db']): string =>
  `postgresql://${encodeURIComponent(db.username)}:${encodeURIComponent(db.password)}@${db.host}:${db.port}/${db.database}?schema=${db.schema}`;

export { createPrismaClient, poolConfig, databaseUrl };
