import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const detailOf = (res) => (res.stderr || res.stdout || String(res.error)).trim().split('\n').slice(-3).join(' | ');
const isMissingTool = (res) => res.error?.code === 'ENOENT';

const targetsOf = (name, manifest) => Object.fromEntries([name, ...Object.values(manifest.sources ?? {}).map((s) => s.api)].map((t) => [t, 'http://localhost']));

// The scenario's init reads its token, so inspect needs one; inspect sends no request, so the made-up value reaches nothing.
const authEnv = (manifest) => (manifest.auth ? [`${manifest.auth.tokenEnv ?? 'RESTLESS_AUTH_TOKEN'}=verify-token`] : []);

export function checkK6({ entries, profileNames, inspect, notFound }) {
  const problems = [];
  const passed = [];
  for (const { name, manifest } of entries) {
    const run = {
      runId: 'verify',
      items: [{ scenario: name, profile: 'smoke', rate: 1, durationSec: 1 }],
      targets: targetsOf(name, manifest),
      safety: { errorRate: 0.5, p99Ms: 60000 },
    };
    const res = inspect(run, authEnv(manifest));
    if (isMissingTool(res)) return [notFound];
    if (res.status === 0) passed.push(name);
    else problems.push(`${name}: k6 inspect failed (exit ${res.status}): ${detailOf(res)}`);
    // Init with the env a Job's pod 1 gets: the grace checks and the setup and teardown timeouts run here.
    if (manifest.writeEnabled?.length) {
      const multi = inspect(run, ['RESTLESS_POD_COUNT=2', 'JOB_COMPLETION_INDEX=1', 'RESTLESS_BACKEND_URL=http://localhost', 'RESTLESS_START_GRACE_SEC=120', 'RESTLESS_TERMINATION_GRACE_SEC=60', ...authEnv(manifest)]);
      if (multi.status !== 0) problems.push(`${name}: k6 inspect of a two-pod run failed (exit ${multi.status}): ${detailOf(multi)}`);
    }
  }

  const [probe] = passed;
  if (!probe) {
    problems.push(`profiles were not checked: ${entries.length === 0 ? 'there is no scenario' : 'no scenario passed k6 inspect'} to probe them with`);
    return problems;
  }
  const probeManifest = entries.find((e) => e.name === probe).manifest;
  // A rate and duration every profile accepts; --execution-requirements makes k6 check the executor config.
  for (const profile of profileNames) {
    const res = inspect(
      {
        runId: 'verify',
        items: [{ scenario: probe, profile, rate: 10, durationSec: 60 }],
        targets: targetsOf(probe, probeManifest),
        safety: { errorRate: 0.5, p99Ms: 60000 },
      },
      authEnv(probeManifest),
    );
    if (res.status !== 0) problems.push(`profile ${profile}: k6 inspect failed (exit ${res.status}): ${detailOf(res)}`);
  }
  return problems;
}

const newestMtime = (dir) => Math.max(0, ...readdirSync(dir, { recursive: true }).map((f) => statSync(join(dir, f)).mtimeMs));

/** The backend's own compiled scenario source, so the check is the code the backend runs at startup. */
export async function checkBackend({ distFile, srcDir, root, entries, knownProblems }) {
  const problems = [];
  const warnings = [];
  if (!existsSync(distFile)) {
    problems.push('app/backend/dist is missing, so the backend scenario source was not checked: run npm ci and npm run build in app/backend');
    return { problems, warnings };
  }
  if (newestMtime(srcDir) > statSync(distFile).mtimeMs) {
    warnings.push('app/backend/dist is older than app/backend/src/scenarios: run npm run build in app/backend');
  }
  try {
    const { ScenarioSource } = await import(pathToFileURL(distFile).href);
    const listed = await ScenarioSource.load(root);
    problems.push(...listed.problems.filter((p) => !knownProblems.includes(p)).map((p) => `backend scenario source: ${p}`));
    const names = new Set(listed.manifests.map((m) => m.name));
    for (const { name } of entries) if (!names.has(name)) problems.push(`${name}: the backend's scenario source does not list it`);
  } catch (err) {
    problems.push(`the backend's scenario source cannot load scenarios/: ${err.message}`);
  }
  return { problems, warnings };
}
