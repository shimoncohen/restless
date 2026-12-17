import { describe, it, expect, afterAll, afterEach } from 'vitest';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stageBase, stageRepo } from '../scripts/lib/stage.mjs';

const FIXTURE = new URL('./fixtures/scenario-repo', import.meta.url).pathname;
// Other test files stage in parallel, so each file lists its own dir; it stays under .stage/, where docker can mount it.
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

describe('stageRepo', () => {
  it('stages under RESTLESS_STAGE_DIR when it is set', () => {
    const { dir, cleanup } = stageRepo(FIXTURE);
    expect(dir.startsWith(`${STAGE}/restless-stage-`)).toBe(true);
    cleanup();
  });

  it('joins the shared folders, the repo scenarios and its tests in one tree', () => {
    const { dir, cleanup } = stageRepo(FIXTURE);
    temps.push(dir);
    expect(readdirSync(join(dir, 'scenarios')).sort()).toEqual(['_lib', '_profiles', '_registry.js', '_schema', '_suites', 'fixture-get']);
    expect(existsSync(join(dir, 'tests/fixture-get.test.js'))).toBe(true);
    cleanup();
    expect(existsSync(dir)).toBe(false);
  });

  it('refuses a scenario folder that starts with an underscore', () => {
    const repo = fixtureCopy();
    mkdirSync(join(repo, 'scenarios/_lib'));
    expect(() => stageRepo(repo)).toThrow(/"_lib" must not start with "_"/);
  });

  const staged = () => readdirSync(stageBase()).filter((f) => f.startsWith('restless-stage-'));

  it('removes the temp dir when it refuses', () => {
    const repo = fixtureCopy();
    mkdirSync(join(repo, 'scenarios/_x'));
    const before = staged();
    expect(() => stageRepo(repo)).toThrow(/must not start/);
    expect(staged()).toEqual(before);
  });

  it('refuses a symlink in scenarios/ or tests/ and removes the temp dir', () => {
    const before = staged();
    for (const link of ['scenarios/fixture-get/leak.js', 'tests/leak.js', 'scenarios/linked']) {
      const repo = fixtureCopy();
      symlinkSync('/etc/hostname', join(repo, link));
      expect(() => stageRepo(repo)).toThrow(`symlink not allowed: ${link}`);
    }
    expect(staged()).toEqual(before);
  });

  it('sweeps staged dirs older than an hour and keeps newer ones', () => {
    const old = mkdtempSync(join(stageBase(), 'restless-stage-'));
    const recent = mkdtempSync(join(stageBase(), 'restless-stage-'));
    const longAgo = new Date(Date.now() - 2 * 3600 * 1000);
    utimesSync(old, longAgo, longAgo);
    stageRepo(FIXTURE).cleanup();
    expect(existsSync(old)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    rmSync(recent, { recursive: true });
  });

  it('refuses a repo without scenarios/', () => {
    const repo = fixtureCopy();
    rmSync(join(repo, 'scenarios'), { recursive: true });
    expect(() => stageRepo(repo)).toThrow(/has no scenarios\/ folder/);
  });
});
