import http from 'k6/http';
import { sleep } from 'k6';

const POLL_SEC = 2;
const MS_PER_SEC = 1000;
const REQUEST_TIMEOUT = '5s';

const parse = (res) => {
  try {
    return JSON.parse(res.body);
  } catch {
    return {};
  }
};
const reason = (res) => {
  const body = parse(res);
  return body.error ?? body.message ?? `status ${res.status} ${res.error ?? ''}`.trim();
};
const message = (err) => String(err?.message ?? err);

// Null without a backend (scripts/run-local.sh): setup and teardown then run locally, as on one pod.
function graceSec(env, name) {
  const sec = Number(env[name]);
  if (!(Number.isFinite(sec) && sec > 0)) throw new Error(`${name} must be a positive number of seconds, got "${env[name]}"`);
  return sec;
}

export function handoffFromEnv(env, deps = { http, sleep, now: Date.now }) {
  if (!env.RESTLESS_BACKEND_URL) return null;
  const pod = Number(env.JOB_COMPLETION_INDEX ?? 0);
  return {
    ...deps,
    pod,
    pods: Number(env.RESTLESS_POD_COUNT ?? 1),
    base: `${env.RESTLESS_BACKEND_URL}/runs/${env.RESTLESS_RUN_ID}/pods/${pod}`,
    // A hung backend must not hold a wait past its deadline or past the stop grace.
    params: { headers: { Authorization: `Bearer ${env.RESTLESS_UPLOAD_TOKEN}`, 'Content-Type': 'application/json' }, timeout: REQUEST_TIMEOUT },
    startGraceSec: graceSec(env, 'RESTLESS_START_GRACE_SEC'),
    terminationGraceSec: graceSec(env, 'RESTLESS_TERMINATION_GRACE_SEC'),
  };
}

const post = (h, path, body) => h.http.post(`${h.base}/${path}`, JSON.stringify(body), h.params);
const posted = (res) => res.status >= 200 && res.status < 300;
const transient = (res) => res.status === 0 || res.status >= 500;
function postRetried(h, path, body) {
  const res = post(h, path, body);
  if (!transient(res)) return res;
  h.sleep(POLL_SEC);
  return post(h, path, body);
}
const pause = (h, deadline) => h.sleep(Math.min(POLL_SEC, (deadline - h.now()) / MS_PER_SEC));

// The backend puts a posted error in the run's reason; otherwise the run shows only the exit code.
function reportingErrors(h, runSetup) {
  try {
    return runSetup();
  } catch (err) {
    post(h, 'setup', { error: message(err) });
    throw err;
  }
}

function shareSetup(h, runSetup) {
  const data = reportingErrors(h, runSetup);
  const res = postRetried(h, 'setup', { data });
  if (posted(res)) return data;
  // Without this the other pods would wait out the whole start grace.
  const error = `could not hand the setup data to the other pods: ${reason(res)}`;
  post(h, 'setup', { error });
  throw new Error(error);
}

function awaitSetup(h) {
  const deadline = h.now() + h.startGraceSec * MS_PER_SEC;
  for (;;) {
    const res = h.http.get(`${h.base}/setup`, h.params);
    if (res.status === 200) return parse(res).data ?? {};
    // 202 means pod 0 has not posted yet; a 5xx or a network error (status 0) may pass.
    if (res.status !== 202 && res.status !== 0 && res.status < 500) {
      throw new Error(parse(res).error !== undefined ? `setup failed in pod 0: ${reason(res)}` : `could not get the setup data: ${reason(res)}`);
    }
    if (h.now() >= deadline) throw new Error(`no setup data from pod 0 after ${h.startGraceSec} s`);
    pause(h, deadline);
  }
}

export function setupOnce(h, runSetup, hasSetup) {
  if (!h || !hasSetup) return runSetup();
  if (h.pods === 1) return reportingErrors(h, runSetup);
  return h.pod === 0 ? shareSetup(h, runSetup) : awaitSetup(h);
}

function missingAfterWait(h) {
  const loadEnded = h.now();
  let deadline = loadEnded + h.startGraceSec * MS_PER_SEC;
  let stopSeen = false;
  for (;;) {
    const res = h.http.get(`${h.base}/load-done`, h.params);
    const answer = res.status === 200 ? parse(res) : { done: [], stopping: false };
    const missing = Array.from({ length: h.pods - 1 }, (_, i) => i + 1).filter((p) => !(answer.done ?? []).includes(p));
    if (missing.length === 0) return missing;
    // After a stop the pod must still fit teardown, its summary and the upload into the termination grace.
    if (answer.stopping && !stopSeen) {
      stopSeen = true;
      deadline = Math.min(deadline, h.now() + (h.terminationGraceSec * MS_PER_SEC) / 2);
    }
    if (h.now() >= deadline) return missing;
    pause(h, deadline);
  }
}

function reportTeardown(h, runTeardown) {
  let outcome = { ok: true };
  let failure;
  try {
    runTeardown();
  } catch (err) {
    failure = err;
    outcome = { ok: false, error: message(err) };
  }
  const res = post(h, 'teardown', outcome);
  if (!posted(res)) console.error(`could not report the teardown outcome: ${reason(res)}`);
  if (failure) throw failure;
}

export function teardownOnce(h, runTeardown, hasTeardown) {
  if (!h || !hasTeardown) return runTeardown();
  if (h.pod > 0) {
    const res = postRetried(h, 'load-done', {});
    if (!posted(res)) console.error(`could not report load done: ${reason(res)}`);
    return undefined;
  }
  if (h.pods > 1) {
    const missing = missingAfterWait(h);
    if (missing.length > 0) console.warn(`cleaning up anyway: pods ${missing.join(', ')} did not report load done`);
  }
  return reportTeardown(h, runTeardown);
}
