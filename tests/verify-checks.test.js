import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync, cpSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkK6, checkBackend } from '../scripts/lib/verify-checks.mjs';

const ok = { status: 0, stdout: '', stderr: '' };
const fail = (stderr) => ({ status: 104, stdout: '', stderr });
const entry = (name, writeEnabled = []) => ({ name, manifest: { name, writeEnabled } });
const profileNames = ['smoke', 'load'];
const scenarioOf = (run) => run.items[0].scenario;

describe('checkK6', () => {
  it('gives a scenario with a source a target for the source api too, in the scenario check and the profile probe', () => {
    const runs = [];
    const withSource = { name: 'a', manifest: { name: 'a', writeEnabled: [], sources: { s: { api: 'catalog-api' } } } };
    checkK6({ entries: [withSource], profileNames, inspect: (run) => (runs.push(run), ok), notFound: 'x' });

    expect(runs.length).toBeGreaterThan(1);
    for (const run of runs) expect(Object.keys(run.targets).sort()).toEqual(['a', 'catalog-api']);
  });

  it('reports a missing k6 once, not once per scenario and profile', () => {
    const calls = [];
    const inspect = (run) => {
      calls.push(run);
      return { status: null, error: Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }) };
    };
    expect(checkK6({ entries: [entry('a'), entry('b')], profileNames, inspect, notFound: 'docker not found: install it or set K6_BIN to a k6 binary' })).toEqual([
      'docker not found: install it or set K6_BIN to a k6 binary',
    ]);
    expect(calls).toHaveLength(1);
  });

  it('probes the profiles with a scenario that passed its own inspect', () => {
    const probes = [];
    const inspect = (run) => {
      if (run.items[0].profile !== 'smoke') probes.push(scenarioOf(run));
      return scenarioOf(run) === 'broken' ? fail('boom') : ok;
    };
    expect(checkK6({ entries: [entry('broken'), entry('good')], profileNames, inspect, notFound: '' })).toEqual([
      'broken: k6 inspect failed (exit 104): boom',
    ]);
    expect(probes).toEqual(['good']);
  });

  it('says the profiles could not be checked when no scenario passed, or there is none', () => {
    const inspect = () => fail('boom');
    expect(checkK6({ entries: [entry('a')], profileNames, inspect, notFound: '' })).toEqual([
      'a: k6 inspect failed (exit 104): boom',
      'profiles were not checked: no scenario passed k6 inspect to probe them with',
    ]);
    expect(checkK6({ entries: [], profileNames, inspect, notFound: '' })).toEqual(['profiles were not checked: there is no scenario to probe them with']);
  });

  it('reports a profile that fails with a working scenario, and a write scenario that fails init in a two-pod run', () => {
    const envs = [];
    const inspect = (run, env = []) => {
      envs.push(env);
      if (env.includes('RESTLESS_POD_COUNT=2')) return fail('handoff broke');
      return run.items[0].profile === 'load' ? fail('bad executor') : ok;
    };
    expect(checkK6({ entries: [entry('w', ['POST /x'])], profileNames, inspect, notFound: '' })).toEqual([
      'w: k6 inspect of a two-pod run failed (exit 104): handoff broke',
      'profile load: k6 inspect failed (exit 104): bad executor',
    ]);
    expect(envs[1]).toEqual(expect.arrayContaining(['JOB_COMPLETION_INDEX=1', 'RESTLESS_BACKEND_URL=http://localhost', 'RESTLESS_START_GRACE_SEC=120']));
  });
  it('gives a scenario that declares auth a made-up token in its token variable, in every inspect', () => {
    const envs = [];
    const inspect = (run, env = []) => {
      envs.push([scenarioOf(run), env]);
      return env.some((e) => e.startsWith('MY_TOKEN=')) || scenarioOf(run) === 'open' ? ok : fail('auth needs the MY_TOKEN environment variable');
    };
    const authed = { name: 'authed', manifest: { name: 'authed', writeEnabled: ['POST /x'], auth: { in: 'header', name: 'x-api-key', tokenEnv: 'MY_TOKEN' } } };
    expect(checkK6({ entries: [authed, entry('open')], profileNames, inspect, notFound: '' })).toEqual([]);
    expect(envs.filter(([name]) => name === 'authed')).toHaveLength(2 + profileNames.length);
    expect(envs.find(([name]) => name === 'open')[1]).toEqual([]);
  });
});

describe('checkBackend', () => {
  const dirs = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function fixture({ problems = [], manifests = [], distAgeSec = -100 }) {
    const dir = mkdtempSync(join(tmpdir(), 'restless-verify-'));
    dirs.push(dir);
    const src = join(dir, 'src');
    mkdirSync(src);
    writeFileSync(join(src, 'scenarioSource.ts'), '');
    const distFile = join(dir, 'scenarioSource.mjs');
    writeFileSync(distFile, `export const ScenarioSource = { load: async () => (${JSON.stringify({ problems, manifests })}) };\n`);
    const at = new Date(Date.now() + distAgeSec * 1000);
    utimesSync(distFile, at, at);
    return { distFile, srcDir: src, root: dir };
  }

  it('reports a problem once when the root loader already found it', async () => {
    const f = fixture({ problems: ['x/manifest.yaml: bad', 'y: only the backend sees this'], manifests: [{ name: 'a' }] });
    const res = await checkBackend({ ...f, entries: [{ name: 'a' }], knownProblems: ['x/manifest.yaml: bad'] });
    expect(res.problems).toEqual(['backend scenario source: y: only the backend sees this']);
  });

  it('reports a scenario the backend does not list, and a missing build', async () => {
    const f = fixture({ manifests: [] });
    expect((await checkBackend({ ...f, entries: [{ name: 'a' }], knownProblems: [] })).problems).toEqual(["a: the backend's scenario source does not list it"]);
    expect((await checkBackend({ ...f, distFile: join(f.root, 'nope.mjs'), entries: [], knownProblems: [] })).problems[0]).toMatch(/^app\/backend\/dist is missing/);
  });

  it('warns, without failing, when the build is older than the backend source', async () => {
    const stale = fixture({ distAgeSec: -3600 });
    const res = await checkBackend({ ...stale, entries: [], knownProblems: [] });
    expect(res.problems).toEqual([]);
    expect(res.warnings).toEqual(['app/backend/dist is older than app/backend/src/scenarios: run npm run build in app/backend']);
    const fresh = fixture({ distAgeSec: 3600 });
    expect((await checkBackend({ ...fresh, entries: [], knownProblems: [] })).warnings).toEqual([]);
  });
});

describe('scenarios:verify without Docker', () => {
  it('says once that docker is missing instead of failing every k6 check', () => {
    const script = fileURLToPath(new URL('../scripts/verify-scenarios.mjs', import.meta.url));
    const env = { ...process.env, DOCKER_BIN: '/nonexistent/docker' };
    delete env.K6_BIN;
    const res = spawnSync(process.execPath, [script], { encoding: 'utf8', env });
    expect(res.status).toBe(1);
    expect(res.stderr.match(/docker not found/g)).toHaveLength(1);
    expect(res.stderr).not.toMatch(/ENOENT/);
  });
});

describe('scenarios:verify backend check', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const run = (env) => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-no-backend-'));
    try {
      for (const f of ['scripts', 'scenarios', 'Dockerfile']) cpSync(join(root, f), join(dir, f), { recursive: true });
      symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'));
      const base = { ...process.env, DOCKER_BIN: '/nonexistent/docker' };
      delete base.K6_BIN;
      return spawnSync(process.execPath, [join(dir, 'scripts/verify-scenarios.mjs')], { encoding: 'utf8', env: { ...base, ...env } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('skips it in the runner image, where K6_BIN is set and there is no backend', () => {
    expect(run({ K6_BIN: '/usr/bin/k6' }).stderr).not.toMatch(/app\/backend/);
  });

  it('fails when a checkout outside the image has no backend', () => {
    expect(run({}).stderr).toMatch(/app\/backend\/dist is missing/);
  });
});
