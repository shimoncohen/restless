import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stageBase } from '../scripts/lib/stage.mjs';

const FIXTURE = new URL('./fixtures/scenario-repo', import.meta.url).pathname;
const script = (name) => new URL(`../scripts/${name}`, import.meta.url).pathname;
const node = (name, ...args) => spawnSync('node', [script(name), ...args], { encoding: 'utf8' });
// Tests here start node scripts, some of which run vitest, and the 5 s default is too short under a full parallel run.
vi.setConfig({ testTimeout: 30000 });
// Child scripts inherit it, so the stage-dir counts below see only this file's runs; under .stage/ docker can mount it.
const STAGE_ROOT = new URL('../.stage', import.meta.url).pathname;
mkdirSync(STAGE_ROOT, { recursive: true });
const STAGE = mkdtempSync(join(STAGE_ROOT, 'test-'));
process.env.RESTLESS_STAGE_DIR = STAGE;
afterAll(() => rmSync(STAGE, { recursive: true, force: true }));

const temps = [];
afterEach(() => temps.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
const fixtureCopy = () => {
  const dir = mkdtempSync(join(tmpdir(), 'restless-fixture-'));
  temps.push(dir);
  cpSync(FIXTURE, dir, { recursive: true });
  return dir;
};

const emptyRepo = () => {
  const dir = mkdtempSync(join(tmpdir(), 'restless-empty-'));
  temps.push(dir);
  cpSync(join(FIXTURE, 'restless-scenarios.yaml'), join(dir, 'restless-scenarios.yaml'));
  mkdirSync(join(dir, 'scenarios'));
  mkdirSync(join(dir, 'tests'));
  return dir;
};

describe('verify-scenarios --repo', () => {
  it('passes on a repo with no scenarios yet and says k6 was not run', () => {
    const res = node('verify-scenarios.mjs', '--repo', emptyRepo());
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/no scenarios in the repo yet/);
  });

  it('passes on the fixture repo', () => {
    const res = node('verify-scenarios.mjs', '--repo', FIXTURE);
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/1 scenario\(s\)/);
  }, 30000);

  it('fails when a scenario requests.js is broken', () => {
    const repo = fixtureCopy();
    writeFileSync(join(repo, 'scenarios/fixture-get/requests.js'), 'export function iterate( {');
    const res = node('verify-scenarios.mjs', '--repo', repo);
    expect(res.status).toBe(1);
  });

  it('exits 2 on a repo without scenarios/ and on an unknown option', () => {
    expect(node('verify-scenarios.mjs', '--repo', tmpdir()).status).toBe(2);
    expect(node('verify-scenarios.mjs', '--bogus').status).toBe(2);
    expect(node('verify-scenarios.mjs', '--repo', '').status).toBe(2);
  });
});

describe('test-repo', () => {
  it('passes on a repo with no tests yet', () => {
    expect(node('test-repo.mjs', '--repo', emptyRepo()).status).toBe(0);
  });

  it('passes on the fixture repo', () => {
    const res = node('test-repo.mjs', '--repo', FIXTURE);
    expect(res.status).toBe(0);
  });

  it('fails when a repo test fails', () => {
    const repo = fixtureCopy();
    writeFileSync(join(repo, 'tests/bad.test.js'), "import { it, expect } from 'vitest';\nit('x', () => expect(1).toBe(2));\n");
    expect(node('test-repo.mjs', '--repo', repo).status).toBe(1);
  });

  it("runs a repo's own tests/fixtures tests", () => {
    const repo = fixtureCopy();
    mkdirSync(join(repo, 'tests/fixtures'));
    writeFileSync(join(repo, 'tests/fixtures/x.test.js'), "import { it, expect } from 'vitest';\nit('x', () => expect(1).toBe(2));\n");
    expect(node('test-repo.mjs', '--repo', repo).status).toBe(1);
  });

  it('warns about a broken manifest and still runs', () => {
    const repo = fixtureCopy();
    mkdirSync(join(repo, 'scenarios/broken'));
    writeFileSync(join(repo, 'scenarios/broken/manifest.yaml'), 'name: broken\n');
    const res = node('test-repo.mjs', '--repo', repo);
    expect(res.stderr).toMatch(/broken/);
    expect(res.status).toBe(0);
  });

  it('stops on SIGTERM with exit 143 and removes the staged dir', async () => {
    const repo = fixtureCopy();
    writeFileSync(join(repo, 'tests/slow.test.js'), "import { it } from 'vitest';\nit('slow', () => new Promise((r) => setTimeout(r, 20000)), 30000);\n");
    const before = readdirSync(stageBase()).length;
    const child = spawn('node', [script('test-repo.mjs'), '--repo', repo], { stdio: 'pipe' });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    await vi.waitFor(() => expect(out).toMatch(/RUN/), { timeout: 15000 });
    const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
    child.kill('SIGTERM');
    expect(await exited).toBe(143);
    expect(readdirSync(stageBase()).length).toBe(before);
  }, 30000);

  it('exits 2 without --repo', () => {
    const res = node('test-repo.mjs');
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/usage:/);
  });
});

describe('changed.mjs --repo', () => {
  it('names the scenarios of that repo', () => {
    const repo = fixtureCopy();
    const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo });
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    writeFileSync(join(repo, 'scenarios/fixture-get/requests.js'), '// edit\n');
    const res = node('skills/changed.mjs', '--base', 'HEAD', '--repo', repo);
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout).scenarios).toEqual(['fixture-get']);
  });

  it('matches a repo that is a subfolder of a bigger git repo', () => {
    const outer = mkdtempSync(join(tmpdir(), 'restless-outer-'));
    temps.push(outer);
    const repo = join(outer, 'sub');
    cpSync(FIXTURE, repo, { recursive: true });
    const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: outer });
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    writeFileSync(join(repo, 'scenarios/fixture-get/requests.js'), '// edit\n');
    const res = node('skills/changed.mjs', '--base', 'HEAD', '--repo', repo);
    expect(JSON.parse(res.stdout).scenarios).toEqual(['fixture-get']);
  });

  it('exits 2 for a repo without scenarios/ and for a base that does not exist', () => {
    const empty = mkdtempSync(join(tmpdir(), 'restless-empty-'));
    temps.push(empty);
    const noScenarios = node('skills/changed.mjs', '--repo', empty);
    expect(noScenarios.status).toBe(2);
    expect(noScenarios.stderr).toMatch(/no scenarios\/ folder/);
    const badBase = node('skills/changed.mjs', '--repo', FIXTURE, '--base', 'no-such-ref');
    expect(badBase.status).toBe(2);
    expect(badBase.stderr).toMatch(/no-such-ref/);
  });
});
