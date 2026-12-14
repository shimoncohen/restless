import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { backendClient, listApis, listRepos, getApi, getSpec, DEFAULT_BACKEND, DEFAULT_ENV } from './lib/backend.mjs';
import { endpointsOf } from '../lib/spec.mjs';

const USAGE = `usage:
  node scripts/skills/catalog.mjs list [--status missing|outdated|ok]
  node scripts/skills/catalog.mjs api <api>
  node scripts/skills/catalog.mjs repos [--api <api>]
  node scripts/skills/catalog.mjs spec <api> --out <file> [--instance <namespace/service>]
options: --env <name> (RESTLESS_ENV, default ${DEFAULT_ENV}), --backend <url> (RESTLESS_BACKEND_URL, default ${DEFAULT_BACKEND})`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { status: { type: 'string' }, out: { type: 'string' }, instance: { type: 'string' }, api: { type: 'string' }, env: { type: 'string' }, backend: { type: 'string' } },
});
const [command, api] = positionals;
const env = values.env ?? process.env.RESTLESS_ENV ?? DEFAULT_ENV;
const client = backendClient(values.backend ?? process.env.RESTLESS_BACKEND_URL ?? DEFAULT_BACKEND);

try {
  if (command === 'list') {
    console.log(JSON.stringify(await listApis(client, env, values.status), null, 2));
  } else if (command === 'repos' && positionals.length === 1) {
    console.log(JSON.stringify(await listRepos(client, { api: values.api, env }), null, 2));
  } else if (command === 'api' && api) {
    console.log(JSON.stringify(await getApi(client, env, api), null, 2));
  } else if (command === 'spec' && api && values.out) {
    const { instance, specHash, spec } = await getSpec(client, env, api, values.instance);
    mkdirSync(dirname(values.out), { recursive: true });
    writeFileSync(values.out, `${JSON.stringify(spec, null, 2)}\n`);
    console.log(JSON.stringify({ api, instance, specHash, file: values.out, endpoints: endpointsOf(spec) }, null, 2));
  } else {
    console.error(USAGE);
    process.exit(2);
  }
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
