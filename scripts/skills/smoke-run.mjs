import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { readYaml } from '../lib/manifests.mjs';
import { SCENARIOS_ROOT } from '../lib/registry.mjs';
import { backendClient, DEFAULT_BACKEND, DEFAULT_ENV } from './lib/backend.mjs';
import { runSmoke } from './lib/smoke.mjs';

const USAGE = `usage: node scripts/skills/smoke-run.mjs (--scenario <name>... | --suite <name>) [--target <scenario or API>=<url>...] [--started-by <who>]
options: --env <name> (RESTLESS_ENV, default ${DEFAULT_ENV}), --backend <url> (RESTLESS_BACKEND_URL, default ${DEFAULT_BACKEND})`;

const { values } = parseArgs({
  options: {
    scenario: { type: 'string', multiple: true, default: [] },
    suite: { type: 'string' },
    target: { type: 'string', multiple: true, default: [] },
    'started-by': { type: 'string', default: 'skill' },
    env: { type: 'string' },
    backend: { type: 'string' },
  },
});
if ((values.scenario.length === 0) === (values.suite === undefined)) {
  console.error(USAGE);
  process.exit(2);
}
const client = backendClient(values.backend ?? process.env.RESTLESS_BACKEND_URL ?? DEFAULT_BACKEND);
const overrides = Object.fromEntries(values.target.map((t) => [t.slice(0, t.indexOf('=')), t.slice(t.indexOf('=') + 1)]));

try {
  const summary = await runSmoke(client, {
    env: values.env ?? process.env.RESTLESS_ENV ?? DEFAULT_ENV,
    scenarios: values.scenario,
    suite: values.suite && readYaml(join(SCENARIOS_ROOT, '_suites', `${values.suite}.yaml`)),
    overrides,
    startedBy: values['started-by'],
    readManifest: (name) => readYaml(join(SCENARIOS_ROOT, name, 'manifest.yaml')),
    log: (line) => console.error(line),
  });
  console.log(JSON.stringify(summary, null, 2));
  process.exit(summary.state === 'passed' ? 0 : 1);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
