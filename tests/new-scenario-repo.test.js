import { describe, it, expect, afterEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const FIXTURE = new URL('./fixtures/scenario-repo', import.meta.url).pathname;
const script = (name) => new URL(`../scripts/${name}`, import.meta.url).pathname;
const node = (name, ...args) => spawnSync('node', [script(name), ...args], { encoding: 'utf8' });
const version = readFileSync(new URL('../scenarios/version.txt', import.meta.url).pathname, 'utf8').trim();

// Tests here start node scripts, some of which run vitest, and the 5 s default is too short under a full parallel run.
vi.setConfig({ testTimeout: 30000 });
const temps = [];
afterEach(() => temps.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'restless-new-'));
  temps.push(dir);
  return dir;
};
const create = (dir, ...extra) =>
  node('new-scenario-repo.mjs', dir, '--name', 'acme', '--git-url', 'https://example.com/acme.git', ...extra);

describe('new-scenario-repo', () => {
  it('writes the marker with the current runner version and the templates with their placeholders filled', () => {
    const dir = join(tempDir(), 'repo');
    expect(create(dir, '--runner-image', 'example.com/runner').status).toBe(0);
    expect(readFileSync(join(dir, 'restless-scenarios.yaml'), 'utf8')).toBe(
      `name: acme\ngitUrl: https://example.com/acme.git\nrunner: ${version}\n`,
    );
    expect(existsSync(join(dir, 'scenarios/.gitkeep'))).toBe(true);
    expect(existsSync(join(dir, 'tests/.gitkeep'))).toBe(true);
    expect(readFileSync(join(dir, 'Dockerfile'), 'utf8')).toContain('_registry.acme.js');
    expect(readFileSync(join(dir, 'Dockerfile'), 'utf8')).toContain('source="https://example.com/acme.git"');
    expect(readFileSync(join(dir, '.github/workflows/ci.yml'), 'utf8')).toContain("'example.com/runner'");
    for (const f of ['Dockerfile', '.github/workflows/ci.yml', 'README.md', '.gitignore']) {
      expect(readFileSync(join(dir, f), 'utf8')).not.toContain('@@');
    }
  });

  // The runner's entrypoint starts a k6 run and ignores the command, so a check without --entrypoint never runs.
  it('runs every docker command in the generated ci.yml with its own entrypoint', () => {
    const dir = join(tempDir(), 'repo');
    create(dir);
    const ci = readFileSync(join(dir, '.github/workflows/ci.yml'), 'utf8');
    const runs = ci.split(/\n\s*-\s/).filter((step) => /docker run\b/.test(step));
    expect(runs.length).toBeGreaterThan(0);
    for (const step of runs) expect(step).toMatch(/docker run\b[^\n]*--entrypoint\s/);
  });

  it('uses the default runner image when none is given', () => {
    const dir = join(tempDir(), 'repo');
    create(dir);
    expect(readFileSync(join(dir, '.github/workflows/ci.yml'), 'utf8')).toContain(
      "'ghcr.io/shimoncohen/restless-runner'",
    );
  });

  it('refuses a non-empty dir and writes nothing', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'keep.txt'), 'x');
    expect(create(dir).status).toBe(2);
    expect(readdirSync(dir)).toEqual(['keep.txt']);
  });

  it('accepts an existing empty dir', () => {
    expect(create(tempDir()).status).toBe(0);
  });

  it.each(['Bad_Name', '-lead', ''])('refuses the name "%s"', (name) => {
    const dir = join(tempDir(), 'repo');
    const res = node('new-scenario-repo.mjs', dir, '--name', name, '--git-url', 'https://example.com/x.git');
    expect(res.status).toBe(2);
    expect(existsSync(dir)).toBe(false);
  });

  it('exits 2 without a git url and creates nothing', () => {
    const dir = join(tempDir(), 'repo');
    expect(node('new-scenario-repo.mjs', dir, '--name', 'acme').status).toBe(2);
    expect(existsSync(dir)).toBe(false);
  });

  it('exits 2 without a name, with an unknown option, and when <dir> is a file', () => {
    const base = tempDir();
    const dir = join(base, 'repo');
    expect(node('new-scenario-repo.mjs', dir, '--git-url', 'https://example.com/x.git').status).toBe(2);
    expect(create(dir, '--bogus', 'x').status).toBe(2);
    expect(existsSync(dir)).toBe(false);
    writeFileSync(dir, 'x');
    const res = create(dir);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('is a file');
  });

  it.each([
    ['--git-url', 'https://example.com/$&.git'],
    ['--git-url', 'https://example.com/a"b.git'],
    ['--git-url', 'https://example.com/a b.git'],
    ['--git-url', 'https://example.com/a\nb.git'],
    ['--git-url', 'https://example.com/@@NAME@@.git'],
    ['--runner-image', 'example.com/run$&'],
    ['--runner-image', "example.com/run'ner"],
    ['--runner-image', 'example.com/run ner'],
    ['--runner-image', 'example.com/run\nner'],
    ['--runner-image', 'example.com/@@GIT_URL@@'],
  ])('refuses %s %j and writes nothing', (option, value) => {
    const dir = join(tempDir(), 'repo');
    const url = option === '--git-url' ? value : 'https://example.com/acme.git';
    const args = ['--name', 'acme', '--git-url', url, ...(option === '--runner-image' ? [option, value] : [])];
    const res = node('new-scenario-repo.mjs', dir, ...args);
    expect(res.status).toBe(2);
    expect(existsSync(dir)).toBe(false);
  });

  it('keeps a value that looks like a placeholder or replacement pattern out of other placeholders', () => {
    const dir = join(tempDir(), 'repo');
    expect(create(dir, '--runner-image', 'example.com/r@sha256:ab-1').status).toBe(0);
    expect(readFileSync(join(dir, '.github/workflows/ci.yml'), 'utf8')).toContain("'example.com/r@sha256:ab-1'");
  });

  describe('the runner version read in the generated ci.yml', () => {
    const readVersion = (marker) => {
      const dir = join(tempDir(), 'repo');
      create(dir);
      const ci = readFileSync(join(dir, '.github/workflows/ci.yml'), 'utf8');
      const cmd = ci.match(/^ +(version="\$\(tr[\s\S]*?head -n1\)")$/m)[1].replace(/\\\n\s*/g, ' ');
      if (marker !== undefined) writeFileSync(join(dir, 'restless-scenarios.yaml'), marker);
      return spawnSync('sh', ['-c', `${cmd}; printf '%s' "$version"`], { cwd: dir, encoding: 'utf8' }).stdout;
    };

    it.each([
      ['the generated marker', undefined],
      ['a double-quoted value', 'name: a\nrunner: "1.2.3"\n'],
      ['a single-quoted value', "name: a\nrunner: '1.2.3'\n"],
      ['a CRLF file', 'name: a\r\nrunner: 1.2.3\r\n'],
    ])('finds the version in %s', (_, marker) => {
      expect(readVersion(marker)).toBe(marker === undefined ? version : '1.2.3');
    });

    it('finds nothing when there is no runner line', () => {
      expect(readVersion('name: a\n')).toBe('');
    });
  });

  it('makes a repo that passes its own verify and tests while it is still empty', () => {
    const dir = join(tempDir(), 'repo');
    expect(create(dir).status).toBe(0);
    expect(node('verify-scenarios.mjs', '--repo', dir).status).toBe(0);
    expect(node('test-repo.mjs', '--repo', dir).status).toBe(0);
  });

  it('makes a repo whose verify and tests pass once the fixture scenario is copied in', () => {
    const dir = join(tempDir(), 'repo');
    create(dir);
    cpSync(join(FIXTURE, 'scenarios'), join(dir, 'scenarios'), { recursive: true });
    cpSync(join(FIXTURE, 'tests'), join(dir, 'tests'), { recursive: true });
    expect(node('verify-scenarios.mjs', '--repo', dir).status).toBe(0);
    expect(node('test-repo.mjs', '--repo', dir).status).toBe(0);
  }, 30000);
});
