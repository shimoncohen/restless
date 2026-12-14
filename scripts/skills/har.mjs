import { readFileSync } from 'node:fs';
import { harEndpoints } from './lib/har.mjs';

const [file, baseUrl] = process.argv.slice(2);
if (!file) {
  console.error('usage: node scripts/skills/har.mjs <recording.har> [<base URL>]');
  process.exit(2);
}
console.log(JSON.stringify(harEndpoints(JSON.parse(readFileSync(file, 'utf8')), baseUrl), null, 2));
