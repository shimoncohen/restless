import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

const script = path.resolve('scripts/check-aliases.mjs');
const tscAlias = path.resolve('node_modules/.bin/tsc-alias');

let project: string;

const write = (file: string, content: string): void => {
  mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
  writeFileSync(path.join(project, file), content);
};

const check = (): { status: number | null; stderr: string } => spawnSync('node', [script], { cwd: project, encoding: 'utf8' });

// A package named like a local folder, as `config` sits next to config/ in this backend.
const buildWithAliases = (baseUrlReplacer: boolean): string => {
  write(
    'tsconfig.json',
    JSON.stringify({ compilerOptions: { baseUrl: '.', outDir: 'dist' }, 'tsc-alias': { replacers: { 'base-url': { enabled: baseUrlReplacer } } } })
  );
  write('config/default.json', '{}');
  write('dist/config/default.json', '{}');
  write('dist/common/config.js', 'const config = require("config");\n');
  write('node_modules/config/index.js', 'module.exports = {};\n');
  execFileSync(tscAlias, ['-p', 'tsconfig.json'], { cwd: project });
  return readFileSync(path.join(project, 'dist/common/config.js'), 'utf8');
};

describe('check-aliases', () => {
  beforeEach(() => {
    project = mkdtempSync(path.join(tmpdir(), 'check-aliases-'));
  });

  afterEach(() => {
    rmSync(project, { recursive: true, force: true });
  });

  it('should fail when tsc-alias rewrites a package import to a local folder that node cannot load', () => {
    expect(buildWithAliases(true)).toContain('require("../config")');

    const { status, stderr } = check();

    expect(status).toBe(1);
    expect(stderr).toContain('common/config.js: cannot resolve ../config');
  });

  it('should pass when the package import is left alone and relative imports resolve', () => {
    expect(buildWithAliases(false)).toContain('require("config")');

    write('dist/index.js', 'require("./common/config");\n');

    expect(check().status).toBe(0);
  });

  it('should fail on a path alias tsc-alias left in place', () => {
    write('dist/index.js', 'require("@common/missing");\n');

    const { status, stderr } = check();

    expect(status).toBe(1);
    expect(stderr).toContain('index.js: unresolved path alias');
  });
});
