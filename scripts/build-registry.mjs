import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { loadScenarios, renderRegistry, REGISTRY_PATH, SCENARIOS_ROOT } from './lib/registry.mjs';

const { values } = parseArgs({ options: { root: { type: 'string' }, out: { type: 'string' } } });
const out = values.out ?? REGISTRY_PATH;
const { entries, problems } = loadScenarios(values.root ?? SCENARIOS_ROOT);
if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
writeFileSync(out, renderRegistry(entries));
console.log(`wrote ${out} with ${entries.length} scenario(s)`);
