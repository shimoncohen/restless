// Usage: node check-request-lines.mjs <requests.ndjson>
// Exits 1, printing the first bad line, when the export is empty or a line is not a request the runner logged.
import { readFileSync } from 'node:fs';

function main(file) {
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  if (lines.length === 0) return 'the request export has no lines';
  for (const line of lines) {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      return `a request line is not JSON: ${line.slice(0, 200)}`;
    }
    if (typeof request.method !== 'string' || typeof request.status !== 'number') {
      return `a request line has no method or status: ${line.slice(0, 200)}`;
    }
  }
  return null;
}

const problem = main(process.argv[2]);
if (problem !== null) {
  console.log(problem);
  process.exit(1);
}
