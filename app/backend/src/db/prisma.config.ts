import { defineConfig } from 'prisma/config';

export = defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // generate runs without a database, so a missing DATABASE_URL must not fail the config load.
  datasource: { url: process.env.DATABASE_URL ?? '' },
});
