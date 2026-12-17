import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, beforeAll, afterAll, it, expect } from 'vitest';
import httpStatusCodes from 'http-status-codes';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import { SERVICES } from '@common/constants';
import { ScenarioSource } from '@src/scenarios/scenarioSource';
import { createTestApp, testAppConfig, testPrisma, type TestApp } from '@tests/helpers/testApp';

describe('catalog', function () {
  let prisma: PrismaClient;
  let t: TestApp;

  beforeAll(async function () {
    prisma = testPrisma();
    t = await createTestApp(prisma);
  });

  afterAll(async function () {
    await prisma.$disconnect();
  });

  it('should list the configured environments with only the auth Secret reference and without the Prometheus address', async function () {
    const response = await t.requestSender.listEnvironments();

    expect(response.status).toBe(httpStatusCodes.OK);
    expect(response).toSatisfyApiSpec();
    expect(response.body).toEqual([
      {
        name: 'dev',
        isProd: false,
        allowedHosts: ['httpbin.test', 'other.test', '127.0.0.1'],
        maxRate: 500,
        authSecret: { name: 'dev-target-auth', key: 'token' },
        safety: { errorRate: 0.2, p99Ms: 5000 },
        scanNamespaces: ['team-a', 'team-b'],
      },
      { name: 'prod', isProd: true, allowedHosts: ['httpbin.test'], maxRate: 100, safety: { errorRate: 0.05, p99Ms: 2000 } },
    ]);
  });

  it('should list the scenarios from their manifests', async function () {
    const response = await t.requestSender.listScenarios();

    expect(response.status).toBe(httpStatusCodes.OK);
    expect(response).toSatisfyApiSpec();
    expect((response.body as { service: string }[]).filter((s) => s.service === 'go-httpbin')).toEqual([
      {
        name: 'httpbin',
        service: 'go-httpbin',
        endpoints: [
          { method: 'GET', path: '/get' },
          { method: 'GET', path: '/uuid' },
          { method: 'POST', path: '/anything' },
        ],
        writeEnabled: ['POST /anything'],
        goals: { p95Ms: 200, errorRate: 0.01, checkRate: 0.99 },
        sampler: false,
        sources: [],
        repo: null,
      },
      {
        name: 'httpbin-flow',
        service: 'go-httpbin',
        endpoints: [
          { method: 'GET', path: '/uuid' },
          { method: 'GET', path: '/anything/{id}' },
        ],
        writeEnabled: [],
        goals: { p95Ms: 200, errorRate: 0.01, checkRate: 0.99 },
        sampler: false,
        sources: [],
        repo: null,
      },
      {
        name: 'httpbin-get',
        service: 'go-httpbin',
        endpoints: [
          { method: 'GET', path: '/get' },
          { method: 'GET', path: '/uuid' },
        ],
        writeEnabled: [],
        goals: { p95Ms: 200, errorRate: 0.01, checkRate: 0.99 },
        sampler: false,
        sources: [],
        repo: null,
      },
    ]);
  });

  it('should list no scenario repos when the scenarios have none', async function () {
    const response = await t.requestSender.listRepos();

    expect(response.status).toBe(httpStatusCodes.OK);
    expect(response).toSatisfyApiSpec();
    expect(response.body).toEqual([]);
  });

  it('should list the scenario repos and mark their scenarios with the repo', async function () {
    const dir = mkdtempSync(path.join(tmpdir(), 'restless-catalog-repos-'));
    cpSync(path.resolve(testAppConfig().scenariosDir), dir, { recursive: true });
    mkdirSync(path.join(dir, '_repos'));
    writeFileSync(path.join(dir, 'version.txt'), '0.1.0\n');
    writeFileSync(path.join(dir, '_repos', 'team.yaml'), 'name: team\ngitUrl: https://git.test/team.git\nrunner: 0.1.0\n');
    writeFileSync(path.join(dir, '_repos', 'team.scenarios'), 'httpbin\n');
    try {
      const withRepos = await createTestApp(prisma, [{ token: SERVICES.SCENARIOS, provider: { useValue: await ScenarioSource.load(dir) } }]);

      const repos = await withRepos.requestSender.listRepos();
      const scenarios = await withRepos.requestSender.listScenarios();

      expect(repos.status).toBe(httpStatusCodes.OK);
      expect(repos).toSatisfyApiSpec();
      expect(repos.body).toEqual([{ name: 'team', gitUrl: 'https://git.test/team.git', runner: '0.1.0', scenarios: ['httpbin'] }]);
      expect(
        (scenarios.body as { name: string; repo: string | null }[]).filter((s) => s.name.startsWith('httpbin')).map((s) => [s.name, s.repo])
      ).toEqual([
        ['httpbin', 'team'],
        ['httpbin-flow', null],
        ['httpbin-get', null],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('should list the sources of a scenario with the params that draw from them', async function () {
    const response = await t.requestSender.listScenarios();

    expect((response.body as { name: string; sources: unknown[] }[]).find((s) => s.name === 'deliveries-api-writes')?.sources).toEqual([
      { name: 'zones', api: 'zones-api', params: ['zone'] },
    ]);
  });

  describe('source items', function () {
    let source: Server;
    let target: string;
    let answer = '';
    const list = async (query: string, scenario = 'deliveries-api-writes', name = 'zones', environment = 'dev') =>
      t.requestSender.listSourceItems({ pathParams: { environment, scenario, source: name }, queryParams: { target: query } });

    beforeAll(async function () {
      source = createServer((_, res) => void res.end(answer));
      await new Promise<void>((resolve) => source.listen(0, '127.0.0.1', resolve));
      target = `http://127.0.0.1:${(source.address() as AddressInfo).port}`;
    });

    afterAll(async function () {
      await new Promise((resolve) => source.close(resolve));
    });

    it('should list the id and label of the items the source gives', async function () {
      answer = JSON.stringify({
        data: { zones: { id: 'a1', name: 'ZONE_A' } },
      });

      const response = await list(target);

      expect(response.status).toBe(httpStatusCodes.OK);
      expect(response).toSatisfyApiSpec();
      expect(response.body).toEqual([{ id: 'a1', label: 'ZONE_A' }]);
    });

    it.each([
      ['a host that is not allowed', 'http://evil.test', httpStatusCodes.BAD_REQUEST, 'target host "evil.test" of zones-api is not allowed in dev'],
      ['a target that is not a URL', 'nope', httpStatusCodes.BAD_REQUEST, 'target URL of zones-api is not valid'],
      ['a target with credentials', 'http://user:pw@127.0.0.1', httpStatusCodes.BAD_REQUEST, 'must not contain credentials'],
      ['a target with a backslash', 'http://127.0.0.1\\@evil.test', httpStatusCodes.BAD_REQUEST, 'must not contain a backslash'],
      ['a target with a query', 'http://127.0.0.1?x=1', httpStatusCodes.BAD_REQUEST, 'must not have a query or fragment'],
    ])('should refuse %s with its reason', async function (_, query, status, message) {
      const response = await list(query);

      expect(response.status).toBe(status);
      expect(response).toSatisfyApiSpec();
      expect((response.body as { message: string }).message).toContain(message);
    });

    it('should answer 404 for an unknown scenario, source and environment', async function () {
      expect((await list(target, 'nope')).status).toBe(httpStatusCodes.NOT_FOUND);
      expect((await list(target, 'deliveries-api-writes', 'nope')).status).toBe(httpStatusCodes.NOT_FOUND);
      expect((await list(target, 'deliveries-api-writes', 'zones', 'nope')).status).toBe(httpStatusCodes.NOT_FOUND);
    });

    it('should answer 404 for an unknown scenario before it looks at a bad target', async function () {
      expect((await list('nope', 'nope')).status).toBe(httpStatusCodes.NOT_FOUND);
      expect((await list('http://evil.test', 'deliveries-api-writes', 'nope')).status).toBe(httpStatusCodes.NOT_FOUND);
    });

    it('should answer 502 with the source error when the source gives no items', async function () {
      answer = '{"error":{}}';

      const response = await list(target);

      expect(response.status).toBe(httpStatusCodes.BAD_GATEWAY);
      expect((response.body as { message: string }).message).toContain('source "zones" cannot be read');
    });
  });

  it('should list the profiles', async function () {
    const response = await t.requestSender.listProfiles();

    expect(response.status).toBe(httpStatusCodes.OK);
    expect(response).toSatisfyApiSpec();
    expect(response.body).toEqual(expect.arrayContaining(['breakpoint', 'load', 'smoke', 'soak', 'spike', 'stress'].map((name) => ({ name }))));
  });
});
