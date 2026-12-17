import {
  chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { SCENARIOS_ROOT, loadScenarios, renderRegistry } from './registry.mjs';

const SHARED = ['_lib', '_profiles', '_schema', '_suites'];
const PREFIX = 'restless-stage-';
const STALE_MS = 3600 * 1000;

// Docker may not see the system temp dir (snap), so with k6 run through docker the staged tree lives in this repo.
// RESTLESS_STAGE_DIR overrides it; tests give each file its own, since they list what is staged.
// Dirs left by a killed run are swept here, since nothing else removes them.
export function stageBase() {
  const base = process.env.RESTLESS_STAGE_DIR ?? (process.env.K6_BIN ? tmpdir() : join(SCENARIOS_ROOT, '..', '.stage'));
  mkdirSync(base, { recursive: true });
  for (const name of readdirSync(base).filter((f) => f.startsWith(PREFIX))) {
    const path = join(base, name);
    if (Date.now() - statSync(path).mtimeMs > STALE_MS) rmSync(path, { recursive: true, force: true });
  }
  return base;
}

// A link in a repo would be copied as a link, and would read whatever it points at outside the repo.
const refuseSymlinks = (repo) => (src) => {
  if (lstatSync(src).isSymbolicLink()) throw new Error(`symlink not allowed: ${relative(repo, src)}`);
  return true;
};

export function stageRepo(repo) {
  const source = join(repo, 'scenarios');
  if (!existsSync(source) || !statSync(source).isDirectory()) throw new Error(`${repo} has no scenarios/ folder`);
  const dir = mkdtempSync(join(stageBase(), PREFIX));
  // k6 runs as another user in a container that mounts this dir.
  chmodSync(dir, 0o755);
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  const copy = (from, to) => cpSync(from, to, { recursive: true, filter: refuseSymlinks(repo) });
  try {
    const staged = join(dir, 'scenarios');
    for (const name of SHARED) cpSync(join(SCENARIOS_ROOT, name), join(staged, name), { recursive: true });
    const folders = readdirSync(source, { withFileTypes: true }).filter((e) => e.isDirectory() || e.isSymbolicLink());
    for (const entry of folders) {
      if (entry.name.startsWith('_')) throw new Error(`scenario folder "${entry.name}" must not start with "_"`);
      copy(join(source, entry.name), join(staged, entry.name));
    }
    // _lib/main.js imports ../_registry.js.
    const { entries, problems } = loadScenarios(staged);
    writeFileSync(join(staged, '_registry.js'), renderRegistry(entries));
    if (existsSync(join(repo, 'tests'))) copy(join(repo, 'tests'), join(dir, 'tests'));
    return { dir, cleanup, problems };
  } catch (err) {
    cleanup();
    throw err;
  }
}
