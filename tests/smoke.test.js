import { describe, it, expect } from 'vitest';
import { checkEnvironment, smokeItems, resolveTargets, checkScenariosKnown, waitForRun, summarize, runSmoke } from '../scripts/skills/lib/smoke.mjs';
import { fakeBackend } from './helpers/fakeBackend.js';

const envs = [
  { name: 'dev', isProd: false },
  { name: 'local', isProd: false },
  { name: 'integration', isProd: false },
  { name: 'prod', isProd: true },
];

describe('checkEnvironment', () => {
  it('allows dev and local only', () => {
    expect(checkEnvironment(envs, 'dev').name).toBe('dev');
    expect(checkEnvironment(envs, 'local').name).toBe('local');
    expect(() => checkEnvironment(envs, 'prod')).toThrow('smoke runs go only to dev or local, not "prod"');
    expect(() => checkEnvironment(envs, 'integration')).toThrow(/not "integration"/);
    expect(() => checkEnvironment(envs, 'qa')).toThrow('unknown environment "qa"; the backend has: dev, local, integration, prod');
  });

  it('refuses an environment named dev that is marked production', () => {
    expect(() => checkEnvironment([{ name: 'dev', isProd: true }], 'dev')).toThrow(/not "dev"/);
  });
});

describe('smokeItems', () => {
  it('runs each scenario, or each suite item, at 1 req/s for 30 s without the suite goals', () => {
    expect(smokeItems({ scenarios: ['a', 'b'] })).toEqual([
      { scenario: 'a', profile: 'smoke', rate: 1, durationSec: 30 },
      { scenario: 'b', profile: 'smoke', rate: 1, durationSec: 30 },
    ]);
    const suite = { items: [{ scenario: 'a', profile: 'load', rate: 300, durationSec: 600, goals: { minRate: 250 } }] };
    expect(smokeItems({ suite })).toEqual([{ scenario: 'a', profile: 'smoke', rate: 1, durationSec: 30 }]);
  });
});

describe('resolveTargets', () => {
  const manifests = [
    { name: 'pets', service: 'petstore' },
    { name: 'pets-writes', service: 'petstore' },
    { name: 'echo', service: 'go-httpbin' },
  ];
  const found = (targets, errors = []) => [200, { targets, errors }];

  it('uses --target first, then the first URL the backend lists for the service', async () => {
    const { client, calls } = fakeBackend({
      'GET /environments/dev/scenarios/pets/targets': found({ petstore: ['http://pets.test', 'http://pets-2.test'] }),
      'GET /environments/dev/scenarios/pets-writes/targets': found({ petstore: ['http://pets.test'] }),
    });
    expect(await resolveTargets(client, 'dev', manifests, { echo: 'http://echo.test' })).toEqual({
      pets: 'http://pets.test',
      'pets-writes': 'http://pets.test',
      echo: 'http://echo.test',
    });
    expect(calls.map((c) => c.key)).not.toContain('GET /environments/dev/scenarios/echo/targets');
  });

  it("also resolves the API of each scenario's source, by its own override or the backend's list", async () => {
    const { client } = fakeBackend({
      'GET /environments/dev/scenarios/products/targets': found({ 'products-api': ['http://products.test'], 'catalog-source': ['http://catalog.test'], zones: [] }),
    });
    const scenarios = [{ name: 'products', service: 'products-api', sources: { products: { api: 'catalog-source' }, zones: { api: 'zones' } } }];

    expect(await resolveTargets(client, 'dev', scenarios, { zones: 'http://zones.test' })).toEqual({
      products: 'http://products.test',
      'catalog-source': 'http://catalog.test',
      zones: 'http://zones.test',
    });
  });

  it('names a source API without a target like a scenario, with the reasons the backend gave', async () => {
    const { client } = fakeBackend({
      'GET /environments/dev/scenarios/products/targets': found({ 'products-api': ['http://products.test'], 'catalog-source': [] }, ['cannot list the Services of namespace team-b: HTTP 403']),
    });

    await expect(resolveTargets(client, 'dev', [{ name: 'products', service: 'products-api', sources: { products: { api: 'catalog-source' } } }])).rejects.toThrow(
      /^no target for catalog-source: .*\(cannot list the Services of namespace team-b: HTTP 403\); pass --target <scenario or API>=<url>$/,
    );
  });

  it('names every scenario without a target', async () => {
    const { client } = fakeBackend(Object.fromEntries(manifests.map((m) => [`GET /environments/dev/scenarios/${m.name}/targets`, found({ [m.service]: [] })])));
    await expect(resolveTargets(client, 'dev', manifests)).rejects.toThrow(/^no target for pets, pets-writes, echo: .* pass --target <scenario or API>=<url>$/);
  });

  it('passes on errors', async () => {
    const { client } = fakeBackend({ 'GET /environments/dev/scenarios/pets/targets': [500, { message: 'db down' }] });
    await expect(resolveTargets(client, 'dev', manifests)).rejects.toThrow(/500 db down/);
  });
});

describe('checkScenariosKnown', () => {
  it('names the scenarios the backend has not loaded', async () => {
    const { client } = fakeBackend({ 'GET /scenarios': [200, [{ name: 'pets' }]] });
    await expect(checkScenariosKnown(client, ['pets'])).resolves.toBeUndefined();
    await expect(checkScenariosKnown(client, ['pets', 'owners', 'owners'])).rejects.toThrow(/^the backend does not list owners: it reads scenarios at startup/);
  });
});

describe('waitForRun', () => {
  const noWait = async () => {};

  it('polls until the run ends', async () => {
    const states = ['starting', 'running', 'collecting', 'passed'];
    const { client, calls } = fakeBackend({ 'GET /runs/r1': () => [200, { id: 'r1', state: states.shift() }] });
    expect(await waitForRun(client, 'r1', { wait: noWait })).toEqual({ id: 'r1', state: 'passed' });
    expect(calls).toHaveLength(4);
  });

  it('stops the run and throws once past the timeout', async () => {
    let t = 0;
    const { client, calls } = fakeBackend({ 'GET /runs/r1': [200, { id: 'r1', state: 'running' }], 'POST /runs/r1/stop': [202, {}] });
    const wait = async () => {
      t += 1000;
    };
    await expect(waitForRun(client, 'r1', { wait, now: () => t, timeoutMs: 3000 })).rejects.toThrow('run r1 still running after 3 s; asked the backend to stop it');
    expect(calls.at(-1).key).toBe('POST /runs/r1/stop');
  });
});

describe('summarize', () => {
  it('lists the failed goals per item', () => {
    const run = { id: 'r1', state: 'failed', verdict: 'failed', reason: 'goal p95Ms failed' };
    const results = [
      { item: 0, goals: [{ goal: 'p95Ms', target: 200, actual: 450, ok: false }, { goal: 'errorRate', target: 0.01, actual: 0, ok: true }] },
      { item: null, goals: [] },
    ];
    expect(summarize(run, results)).toEqual({ ...run, failedGoals: [{ item: 0, goal: 'p95Ms', target: 200, actual: 450 }], discovery: [], warnings: [] });
  });

  const run = { id: 'r1', state: 'passed', verdict: 'passed', reason: null };
  const sampler = (item, valid, probes) => ({ item, discovery: { probes, valid, misses: probes - valid, errors: 0, sourceItems: { products: { items: 200, dropped: 0 } } } });

  it('lists what discovery found per sampled item, named by its scenario', () => {
    const summary = summarize(run, [], [sampler(1, 30, 100)], ['httpbin-get', 'tiles']);

    expect(summary.discovery).toEqual([{ item: 1, scenario: 'tiles', probes: 100, valid: 30, misses: 70, errors: 0, sourceItems: { products: { items: 200, dropped: 0 } } }]);
    expect(summary.warnings).toEqual([]);
  });

  it('warns when discovery found fewer valid values than it aims for, and only then', () => {
    const summary = summarize(run, [], [sampler(0, 9, 300), sampler(1, 29, 300), sampler(2, 30, 120)], ['tiles', 'deliveries', 'orders']);

    expect(summary.warnings).toEqual([
      'tiles: discovery found 9 valid of 300 probes (291 misses, 0 errors), under the 30 it aims for. The target may lack data, so most of the load would land on misses and errors.',
      'deliveries: discovery found 29 valid of 300 probes (271 misses, 0 errors), under the 30 it aims for. The target may lack data, so most of the load would land on misses and errors.',
    ]);
  });

  it('still passes a run whose discovery warns', () => {
    expect(summarize(run, [], [sampler(0, 0, 300)], ['tiles']).state).toBe('passed');
  });
});

describe('runSmoke', () => {
  const manifests = { 'httpbin-get': { name: 'httpbin-get', service: 'go-httpbin' } };
  const routes = (states) => ({
    'GET /environments': [200, envs],
    'GET /scenarios': [200, [{ name: 'httpbin-get' }]],
    'GET /environments/local/scenarios/httpbin-get/targets': [200, { targets: { 'go-httpbin': ['http://httpbin.test'] }, errors: [] }],
    'POST /runs': [201, { id: 'r1', state: 'starting' }],
    'GET /runs/r1': () => [200, { id: 'r1', state: states.shift(), verdict: 'passed', reason: null }],
    'GET /runs/r1/results': [200, { verdict: 'passed', incomplete: false, results: [{ item: 0, goals: [{ goal: 'p95Ms', target: 200, actual: 1, ok: true }] }] }],
  });
  const options = { env: 'local', scenarios: ['httpbin-get'], startedBy: 'test', readManifest: (n) => manifests[n], wait: { wait: async () => {} } };

  it('starts the run through POST /runs with the catalog target and returns the summary', async () => {
    const { client, calls } = fakeBackend(routes(['running', 'passed']));
    expect(await runSmoke(client, options)).toEqual({ id: 'r1', state: 'passed', verdict: 'passed', reason: null, failedGoals: [], discovery: [], warnings: [] });
    expect(calls.find((c) => c.key === 'POST /runs').body).toEqual({
      environment: 'local',
      items: [{ scenario: 'httpbin-get', profile: 'smoke', rate: 1, durationSec: 30 }],
      targets: { 'httpbin-get': 'http://httpbin.test' },
      startedBy: 'test',
    });
  });

  it("reads discovery from the run's samplers and names each item's scenario", async () => {
    const withSamplers = routes(['passed']);
    const [status, body] = withSamplers['GET /runs/r1/results'];
    withSamplers['GET /runs/r1/results'] = [status, { ...body, samplers: [{ item: 0, discovery: { probes: 300, valid: 9, misses: 291, errors: 0 } }] }];
    const { client } = fakeBackend(withSamplers);

    const summary = await runSmoke(client, options);

    expect(summary.discovery).toEqual([{ item: 0, scenario: 'httpbin-get', probes: 300, valid: 9, misses: 291, errors: 0 }]);
    expect(summary.warnings).toEqual([expect.stringMatching(/^httpbin-get: discovery found 9 valid of 300 probes/)]);
  });

  it('starts nothing in an unknown environment', async () => {
    const { client, calls } = fakeBackend(routes([]));
    await expect(runSmoke(client, { ...options, env: 'qa' })).rejects.toThrow('unknown environment "qa"');
    expect(calls.map((c) => c.key)).toEqual(['GET /environments']);
  });

  it('starts nothing in a production environment', async () => {
    const { client, calls } = fakeBackend(routes([]));
    await expect(runSmoke(client, { ...options, env: 'prod' })).rejects.toThrow(/not "prod"/);
    expect(calls.map((c) => c.key)).toEqual(['GET /environments']);
  });
});
