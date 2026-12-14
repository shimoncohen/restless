import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const script = new URL('../scripts/skills/changed.mjs', import.meta.url).pathname;
let repo;
const run = (...args) => spawnSync('node', [script, ...args], { cwd: repo, encoding: 'utf8' });

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'restless-changed-'));
  const git = (...a) => execFileSync('git', a, { cwd: repo });
  git('init', '-q');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
  mkdirSync(join(repo, 'docs'));
  writeFileSync(join(repo, 'docs', 'é.md'), 'x');
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe('changed.mjs', () => {
  it('refuses a base that starts with a dash and never hands it to git as an option', () => {
    const out = join(repo, 'leak.txt');
    const res = run('--base=--output=' + out);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/base/);
    expect(existsSync(out)).toBe(false);
  });

  it('refuses a base that is not a commit', () => {
    const res = run('--base', 'no-such-ref');
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/no-such-ref/);
  });

  it('lists non-ASCII paths unquoted', () => {
    const res = run('--base', 'HEAD');
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout).files).toEqual(['docs/é.md']);
  });
});
