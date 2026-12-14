import { describe, it, expect } from 'vitest';
import { databaseUrl, poolConfig } from '@src/db/createConnection';

describe('poolConfig', () => {
  it('should map the username and bound the connect time', () => {
    const db = { host: 'db.test', port: 5432, database: 'restless', schema: 'restless', username: 'u', password: 'p' };

    expect(poolConfig(db)).toMatchObject({ user: 'u', host: 'db.test', connectionTimeoutMillis: 5000 });
  });
});

describe('databaseUrl', () => {
  it('should encode the credentials and name the schema', () => {
    const db = { host: 'db.test', port: 5432, database: 'restless', schema: 'restless', username: 'restless user', password: 'p@ss/word' };

    expect(databaseUrl(db)).toBe('postgresql://restless%20user:p%40ss%2Fword@db.test:5432/restless?schema=restless');
  });
});
