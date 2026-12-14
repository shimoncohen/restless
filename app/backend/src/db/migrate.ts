import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { join } from 'node:path';
import { loadAppConfig } from '@common/appConfig';
import { databaseUrl } from './createConnection';

type Spawner = (args: string[], env: NodeJS.ProcessEnv) => Pick<SpawnSyncReturns<Buffer>, 'status' | 'signal' | 'error'>;

const spawnNode: Spawner = (args, env) => spawnSync(process.execPath, args, { env, stdio: 'inherit' });

function runMigrations(env: NodeJS.ProcessEnv, spawn: Spawner = spawnNode, log: (message: string) => void = console.error): number {
  let url: string;
  try {
    url = databaseUrl(loadAppConfig(env.RESTLESS_APP_CONFIG, env).db);
  } catch (error) {
    log((error as Error).message);
    return 1;
  }
  const cli = require.resolve('prisma/build/index.js');
  const result = spawn([cli, 'migrate', 'deploy', '--schema', join(__dirname, 'prisma', 'schema.prisma')], { ...env, ['DATABASE_URL']: url });
  if (result.error) {
    log(`cannot run prisma migrate deploy: ${result.error.message}`);
  } else if (result.signal !== null) {
    log(`prisma migrate deploy was killed by ${result.signal}`);
  }
  return result.status ?? 1;
}

if (require.main === module) {
  process.exit(runMigrations(process.env));
}

export { runMigrations };
export type { Spawner };
