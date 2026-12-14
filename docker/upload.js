// Run by the entrypoint after the test, with k6 itself as the HTTP client: BusyBox wget cuts a binary body at its first zero byte.
import http from 'k6/http';
import { sleep } from 'k6';
import exec from 'k6/execution';

const ATTEMPTS = 4;
const dir = __ENV.RESTLESS_RESULTS_DIR || '/results';
const base = `${__ENV.RESTLESS_BACKEND_URL}/runs/${__ENV.RESTLESS_RUN_ID}/pods/${__ENV.JOB_COMPLETION_INDEX || '0'}`;
const backoffSec = Number(__ENV.RESTLESS_UPLOAD_BACKOFF_SEC ?? 5);
const BASE_TIMEOUT_MS = 30_000;
const TIMEOUT_MS_PER_MB = 2_000;
const DEFAULT_DEADLINE_SEC = 600;
const deadlineSec = Number(__ENV.RESTLESS_UPLOAD_DEADLINE_SEC ?? DEFAULT_DEADLINE_SEC);

// k6 opens files only at init; a file the run did not write is skipped.
function read(name) {
  try {
    return open(`${dir}/${name}`, 'b');
  } catch {
    return null;
  }
}
// One k6 run per request part, so a part is opened alone and only while it is uploaded.
const partFile = __ENV.RESTLESS_UPLOAD_PART;
const step = __ENV.RESTLESS_UPLOAD_STEP;
const partBody = partFile ? open(partFile, 'b') : null;
const files = partFile || step === 'complete' ? [] : [
  ['summary', read('summary.json.gz')],
  ['report', read('report.html.gz')],
  ['samples', read('samples.min.csv.gz')],
].filter(([, body]) => body !== null);

// The summary is plain JSON, which k6 reads as text; the gzipped copy above is what gets uploaded.
function highestVus() {
  try {
    const max = JSON.parse(open(`${dir}/summary.json`)).metrics?.vus_max?.values?.max;
    return Number.isInteger(max) && max >= 0 ? max : undefined;
  } catch {
    return undefined;
  }
}
const vusMax = highestVus();

export const options = { vus: 1, iterations: 1 };

let startedAt;
let refused = false;
const pastDeadline = () => Date.now() - startedAt >= deadlineSec * 1000;

function post(path, body, contentType, extraHeaders = {}) {
  const megabytes = (body.byteLength ?? body.length) / (1024 * 1024);
  const timeout = BASE_TIMEOUT_MS + Math.round(megabytes * TIMEOUT_MS_PER_MB);
  const params = { headers: { Authorization: `Bearer ${__ENV.RESTLESS_UPLOAD_TOKEN}`, 'Content-Type': contentType, ...extraHeaders }, timeout, responseType: 'none' };
  for (let attempt = 1; ; attempt++) {
    const res = http.post(`${base}/${path}`, body, params);
    if (res.status >= 200 && res.status < 300) return true;
    // A refusal (wrong token, ended run, file too large) would not change on a retry.
    // Past the deadline only `complete` keeps retrying, so the backend still learns the pod is done.
    if ((res.status >= 400 && res.status < 500) || attempt === ATTEMPTS || (path !== 'complete' && pastDeadline())) {
      if (res.status === 413) refused = true;
      console.error(`upload ${path} failed after ${attempt} attempts: status ${res.status} ${res.error ?? ''}`);
      return false;
    }
    sleep(attempt * backoffSec);
  }
}

// The entrypoint sets these only when it could read them; anything else is left out rather than sent as a wrong number.
function memoryField(name, env) {
  return /^\d+$/.test(env ?? '') ? { [name]: Number(env) } : {};
}

export default function () {
  // A failed file must not stop the others or the exit code: the backend treats a missing file as missing.
  let failed = false;
  startedAt = Date.now();
  if (partBody !== null) {
    const lines = __ENV.RESTLESS_UPLOAD_PART_LINES;
    const truncated = __ENV.RESTLESS_UPLOAD_PART_TRUNCATED;
    const extra = { ...(lines ? { 'X-Restless-Lines': lines } : {}), ...(truncated ? { 'X-Restless-Truncated': truncated } : {}) };
    if (!post(`artifacts/requests/${__ENV.RESTLESS_UPLOAD_PART_NUMBER}`, partBody, 'application/gzip', extra)) exec.test.abort('part upload failed');
    return;
  }
  for (const [kind, body] of files) {
    if (pastDeadline()) {
      console.error(`upload ${kind} skipped: the ${deadlineSec} s upload deadline passed`);
      failed = true;
      continue;
    }
    if (!post(`artifacts/${kind}`, body, 'application/gzip')) failed = true;
  }
  if (step === 'files') {
    if (failed) exec.test.abort('results upload failed');
    return;
  }
  // Last, so the backend counts the pod as done only once all of its files have been tried.
  if (!post('complete', JSON.stringify({
    exitCode: Number(__ENV.RESTLESS_EXIT_CODE),
    ...memoryField('memoryPeakBytes', __ENV.RESTLESS_MEMORY_PEAK_BYTES),
    ...memoryField('memoryLimitBytes', __ENV.RESTLESS_MEMORY_LIMIT_BYTES),
    ...(vusMax === undefined ? {} : { vusMax }),
  }), 'application/json')) failed = true;
  if (failed) exec.test.abort('results upload failed');
}

// k6 can write files only here.
export function handleSummary() {
  return refused && partBody !== null ? { [`${dir}/part-refused`]: '1' } : {};
}
