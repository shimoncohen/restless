// Usage: node scripts/skills/changed.mjs [--base <ref>] [--repo <scenario repo>]
// Prints the files changed against the base and the scenarios and suites they affect; with --repo the scenario
// names come from that repo and the suites from this one. Exit codes: 0 ok, 2 usage, bad base or
// no scenarios/ folder.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { scenarioNames } from '../lib/manifests.mjs';
import { SCENARIOS_ROOT } from '../lib/registry.mjs';
import { affected } from './lib/changed.mjs';

let values;
try {
  const options = { base: { type: 'string', default: 'origin/master' }, repo: { type: 'string' } };
  ({ values } = parseArgs({ options }));
} catch (err) {
  console.error(`${err.message}\nusage: node scripts/skills/changed.mjs [--base <ref>] [--repo <scenario repo>]`);
  process.exit(2);
}
const scenariosDir = values.repo ? join(values.repo, 'scenarios') : SCENARIOS_ROOT;
if (!existsSync(scenariosDir)) {
  console.error(`${values.repo} has no scenarios/ folder`);
  process.exit(2);
}
// --relative keeps paths relative to the repo when it is a subfolder of a bigger git repo.
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', cwd: values.repo }).split('\0');
try {
  if (values.base.startsWith('-')) throw new Error('must not start with "-"');
  const verify = ['rev-parse', '--verify', '--end-of-options', `${values.base}^{commit}`];
  execFileSync('git', verify, { stdio: 'pipe', cwd: values.repo });
} catch (err) {
  console.error(`--base ${values.base} is not a commit: ${err.message.split('\n')[0]}`);
  process.exit(2);
}
const files = [
  ...git('diff', '-z', '--relative', '--name-only', `${values.base}...HEAD`, '--'),
  ...git('diff', '-z', '--relative', '--name-only', 'HEAD', '--'),
  ...git('ls-files', '-z', '--others', '--exclude-standard'),
].filter(Boolean);
const suites = readdirSync(`${SCENARIOS_ROOT}_suites`).filter((f) => f.endsWith('.yaml')).map((f) => f.slice(0, -5));
const hit = affected(files, { scenarios: scenarioNames(scenariosDir), suites });
console.log(JSON.stringify({ base: values.base, files: [...new Set(files)].sort(), ...hit }, null, 2));
