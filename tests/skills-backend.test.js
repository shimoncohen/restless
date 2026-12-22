import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { backendClient, listApis, listRepos, getSpec, scenarioTargets } from '../scripts/skills/lib/backend.mjs';
import { specHash } from '../scripts/lib/spec.mjs';
import { fakeBackend } from './helpers/fakeBackend.js';

const spec = JSON.parse(readFileSync(new URL('./fixtures/petstore-v1.json', import.meta.url), 'utf8'));

describe('backendClient', () => {
  it('returns the JSON body and names the request and message on an error', async () => {
    const { client } = fakeBackend({ 'GET /environments': [200, [{ name: 'dev' }]], 'GET /boom': [500, 'upstream down'] });
    await expect(client.get('/environments')).resolves.toEqual([{ name: 'dev' }]);
    await expect(client.get('/nope')).rejects.toThrow('GET http://restless.test/nope: 404 Not Found');
    await expect(client.get('/boom')).rejects.toThrow('GET http://restless.test/boom: 500 upstream down');
  });

  it('names the content type of a 200 response that is not JSON', async () => {
    const { client } = fakeBackend({ 'GET /login': [200, '<html>sign in</html>'] });
    await expect(client.get('/login')).rejects.toThrow('GET http://restless.test/login: expected JSON, got text/plain;charset=UTF-8');
  });

  it('says the backend is unreachable when the request itself fails', async () => {
    const client = backendClient('http://restless.test', async () => {
      throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') });
    });
    await expect(client.get('/runs')).rejects.toThrow('GET http://restless.test/runs: cannot reach the backend (connect ECONNREFUSED)');
  });
});

describe('listApis', () => {
  it('filters by status', async () => {
    const apis = [{ name: 'a', status: 'missing' }, { name: 'b', status: 'outdated' }, { name: 'c', status: 'missing' }];
    const { client } = fakeBackend({ 'GET /environments/dev/apis': [200, apis] });
    expect(await listApis(client, 'dev', 'missing')).toEqual(['a', 'c']);
    expect(await listApis(client, 'dev')).toEqual(['a', 'b', 'c']);
  });
});

describe('listRepos', () => {
  const repos = [
    { name: 'a', gitUrl: 'https://x/a.git', runner: '0.1.0', scenarios: ['s1', 's2'] },
    { name: 'b', gitUrl: 'https://x/b.git', runner: '0.1.0', scenarios: ['s3'] },
  ];
  const routes = { 'GET /repos': [200, repos], 'GET /environments/dev/apis/pets': [200, { scenarios: [{ name: 's2' }, { name: 'inside-image' }] }] };

  it('returns the repos as they are', async () => {
    const { client } = fakeBackend(routes);
    expect(await listRepos(client)).toEqual(repos);
  });

  it('marks the repos that hold one of the API scenarios', async () => {
    const { client } = fakeBackend(routes);
    const marked = await listRepos(client, { api: 'pets', env: 'dev' });
    expect(marked.map((r) => [r.name, r.holdsApi])).toEqual([['a', true], ['b', false]]);
  });
});

describe('listRepos with an unknown API', () => {
  it('rejects with the backend error', async () => {
    const { client } = fakeBackend({ 'GET /repos': [200, []] });
    await expect(listRepos(client, { api: 'nope', env: 'dev' })).rejects.toThrow(/404/);
  });
});

describe('getSpec', () => {
  it('asks for the instance and checks the hash', async () => {
    const { client, calls } = fakeBackend({
      'GET /environments/dev/apis/pets/spec?instance=team-a%2Fpets': [200, { instance: 'team-a/pets', specHash: specHash(spec), spec }],
      'GET /environments/dev/apis/pets/spec': [200, { instance: 'team-b/pets', specHash: 'sha256:other', spec }],
    });
    await expect(getSpec(client, 'dev', 'pets', 'team-a/pets')).resolves.toMatchObject({ instance: 'team-a/pets' });
    await expect(getSpec(client, 'dev', 'pets')).rejects.toThrow(/specHash sha256:other is not the hash of the spec it returned/);
    expect(calls.map((c) => c.key)).toEqual(['GET /environments/dev/apis/pets/spec?instance=team-a%2Fpets', 'GET /environments/dev/apis/pets/spec']);
  });
});

describe('scenarioTargets', () => {
  it("reads the scenario's targets in the environment, encoding both names", async () => {
    const { client, calls } = fakeBackend({ 'GET /environments/my%20env/scenarios/pets/targets': [200, { targets: { petstore: ['http://a'] }, errors: [] }] });
    await expect(scenarioTargets(client, 'my env', 'pets')).resolves.toEqual({ targets: { petstore: ['http://a'] }, errors: [] });
    expect(calls.map((c) => c.key)).toEqual(['GET /environments/my%20env/scenarios/pets/targets']);
  });
});
