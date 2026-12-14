// Usage: node scripts/test-repo.mjs --repo <scenario repo>
// Runs the repo's tests/**/*.test.js with this repo's Vitest config (k6 stubs), on the repo staged with the runner
// files. Exit codes: Vitest's own, 2 usage, 130 on SIGINT, 143 on SIGTERM.
import { spawn } from 'node:child_process';
import { existsSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { stageRepo } from './lib/stage.mjs';

const TOOLS = fileURLToPath(new URL('../', import.meta.url));
const USAGE = 'usage: node scripts/test-repo.mjs --repo <scenario repo>';

function stage(repo) {
  try {
    const staged = stageRepo(repo);
    for (const problem of staged.problems) console.warn(`warning: ${problem}`);
    return staged;
  } catch (err) {
    console.error(err.message);
    return undefined;
  }
}

function runVitest(staged) {
  // The staged tests import vitest by name, which resolves from node_modules above them.
  symlinkSync(join(TOOLS, 'node_modules'), join(staged.dir, 'node_modules'));
  // Tests import helpers from ./stubs/ as well as through the k6 aliases; both must reach the same module.
  const stubs = join(staged.dir, 'tests', 'stubs');
  if (existsSync(join(staged.dir, 'tests')) && !existsSync(stubs)) symlinkSync(join(TOOLS, 'tests', 'stubs'), stubs);
  const vitest = join(dirname(fileURLToPath(import.meta.resolve('vitest/package.json'))), 'vitest.mjs');
  // The default loader writes a temp file next to the config, which the image's tools dir does not allow.
  const config = join(TOOLS, 'vitest.config.js');
  const args = [vitest, 'run', '--passWithNoTests', '--root', staged.dir, '--config', config, '--configLoader', 'runner'];
  const child = spawn(process.execPath, args, { stdio: 'inherit' });
  const stop = (signal, code) => process.once(signal, () => {
    child.kill(signal);
    staged.cleanup();
    process.exit(code);
  });
  stop('SIGINT', 130);
  stop('SIGTERM', 143);
  return new Promise((resolve) => child.on('exit', (code) => resolve(code ?? 1)));
}

async function main() {
  let repo;
  try {
    repo = parseArgs({ options: { repo: { type: 'string' } } }).values.repo;
    if (!repo) throw new Error('--repo is required');
  } catch (err) {
    console.error(`${err.message}\n${USAGE}`);
    return 2;
  }
  const staged = stage(repo);
  if (!staged) return 2;
  try {
    return await runVitest(staged);
  } finally {
    staged.cleanup();
  }
}

process.exitCode = await main();
