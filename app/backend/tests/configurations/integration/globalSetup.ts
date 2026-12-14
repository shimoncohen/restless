import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { loadAppConfig } from '../../../src/common/appConfig';
import { databaseUrl } from '../../../src/db/createConnection';

const compose = ['compose', '-f', path.join(__dirname, 'docker-compose.yaml')];

export function setup(): void {
  execFileSync('docker', [...compose, 'up', '-d', '--wait'], { stdio: 'inherit' });
  // eslint-disable-next-line @typescript-eslint/naming-convention
  const config = loadAppConfig(path.resolve('tests/fixtures/app.test.yaml'), { RESTLESS_DB_PASSWORD: 'postgres' });
  execFileSync('node_modules/.bin/prisma', ['migrate', 'deploy', '--schema', './src/db/prisma/schema.prisma'], {
    stdio: 'inherit',
    // eslint-disable-next-line @typescript-eslint/naming-convention
    env: { ...process.env, DATABASE_URL: databaseUrl(config.db) },
  });
}

export function teardown(): void {
  execFileSync('docker', [...compose, 'down', '--volumes'], { stdio: 'inherit' });
}
