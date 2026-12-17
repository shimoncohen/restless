import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, beforeAll, afterAll, it, expect } from 'vitest';
import httpStatusCodes from 'http-status-codes';
import supertest from 'supertest';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import { createTestApp, testPrisma, type TestApp } from '@tests/helpers/testApp';

describe('ui', function () {
  let prisma: PrismaClient;
  let t: TestApp;
  let dir: string;

  beforeAll(async function () {
    dir = mkdtempSync(join(tmpdir(), 'restless-ui-'));
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>restless ui</title>');
    writeFileSync(join(dir, 'assets', 'app.js'), 'console.log(1)');
    process.env.RESTLESS_UI_DIR = dir;
    prisma = testPrisma();
    t = await createTestApp(prisma);
  });

  afterAll(async function () {
    delete process.env.RESTLESS_UI_DIR;
    rmSync(dir, { recursive: true });
    await prisma.$disconnect();
  });

  it.each(['/', '/new', '/history', '/run/8a354d32-e401-4442-8152-f56d27651fb9'])(
    'should serve index.html for the page route %s',
    async function (path) {
      const response = await supertest(t.app).get(path).set('Accept', 'text/html');

      expect(response.status).toBe(httpStatusCodes.OK);
      expect(response.text).toContain('<title>restless ui</title>');
    }
  );

  it('should serve a built asset as it is', async function () {
    const response = await supertest(t.app).get('/assets/app.js');

    expect(response.status).toBe(httpStatusCodes.OK);
    expect(response.text).toBe('console.log(1)');
  });

  it('should answer 404 for a missing asset, even when the client accepts anything', async function () {
    const response = await supertest(t.app).get('/assets/nope.js').set('Accept', '*/*');

    expect(response.status).toBe(httpStatusCodes.NOT_FOUND);
  });

  it('should not serve the page to a client that does not name text/html', async function () {
    const response = await supertest(t.app).get('/history').set('Accept', '*/*');

    expect(response.status).toBe(httpStatusCodes.NOT_FOUND);
  });

  it('should cache hashed assets for good and never the page', async function () {
    const asset = await supertest(t.app).get('/assets/app.js');
    const index = await supertest(t.app).get('/index.html');
    const route = await supertest(t.app).get('/history').set('Accept', 'text/html');

    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(index.headers['cache-control']).toBe('no-cache');
    expect(route.headers['cache-control']).toBe('no-cache');
  });

  it('should keep answering API routes with JSON, even when the client accepts HTML', async function () {
    const list = await supertest(t.app).get('/environments').set('Accept', 'text/html,application/json');
    const missing = await supertest(t.app).get('/runs/no-such-run').set('Accept', 'text/html');
    const repos = await supertest(t.app).get('/repos').set('Accept', 'text/html,application/json');

    expect(list.status).toBe(httpStatusCodes.OK);
    expect(list.body).toBeInstanceOf(Array);
    expect(repos.body).toBeInstanceOf(Array);
    expect(missing.status).toBe(httpStatusCodes.NOT_FOUND);
    expect(missing.body).toHaveProperty('message');
  });

  it('should keep the docs and not answer a non-HTML request for an unknown path with the page', async function () {
    const docs = await supertest(t.app).get('/docs/api/').set('Accept', 'text/html');
    const unknown = await supertest(t.app).get('/nope.json').set('Accept', 'application/json');

    expect(docs.status).toBe(httpStatusCodes.OK);
    expect(docs.text).not.toContain('<title>restless ui</title>');
    expect(unknown.status).toBe(httpStatusCodes.NOT_FOUND);
  });
});
