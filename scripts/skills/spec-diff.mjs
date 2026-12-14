import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { parse } from 'yaml';
import { diffSpecs, forScenario, changeList } from '../lib/spec.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { manifest: { type: 'string' }, markdown: { type: 'boolean' } } });
if (positionals.length !== 2) {
  console.error('usage: node scripts/skills/spec-diff.mjs <old-spec.json> <new-spec.json> [--manifest scenarios/<name>/manifest.yaml] [--markdown]');
  process.exit(2);
}
const [before, after] = positionals.map((file) => JSON.parse(readFileSync(file, 'utf8')));
let diff = diffSpecs(before, after);
if (values.manifest) diff = forScenario(diff, parse(readFileSync(values.manifest, 'utf8')));
process.stdout.write(values.markdown ? changeList(diff) : `${JSON.stringify(diff, null, 2)}\n`);
