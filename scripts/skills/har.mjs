import { readFileSync } from 'node:fs';
import { harEndpoints } from './lib/har.mjs';
import { harFlow } from './lib/har-flow.mjs';

const args = process.argv.slice(2);
const flow = args[0] === '--flow';
const [file, baseUrl] = flow ? args.slice(1) : args;
if (!file) {
  console.error('usage: node scripts/skills/har.mjs [--flow] <recording.har> [<base URL>]');
  process.exit(2);
}
const har = JSON.parse(readFileSync(file, 'utf8'));
console.log(JSON.stringify(flow ? harFlow(har, baseUrl) : harEndpoints(har, baseUrl), null, 2));
