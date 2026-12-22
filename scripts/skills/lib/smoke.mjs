import { TARGET_VALID } from '../../../scenarios/_lib/sampling.js';
import { scenarioTargets } from './backend.mjs';

export const SMOKE = { profile: 'smoke', rate: 1, durationSec: 30 };
export const SMOKE_ENVIRONMENTS = ['dev', 'local'];
const ENDED = new Set(['passed', 'failed', 'finished', 'aborted', 'error']);

export function checkEnvironment(environments, name) {
  const env = environments.find((e) => e.name === name);
  if (!env) throw new Error(`unknown environment "${name}"; the backend has: ${environments.map((e) => e.name).join(', ')}`);
  if (env.isProd || !SMOKE_ENVIRONMENTS.includes(name)) throw new Error(`smoke runs go only to ${SMOKE_ENVIRONMENTS.join(' or ')}, not "${name}"`);
  return env;
}

// Suite goals are set for the suite's own rates, so at 1 req/s only the manifests' default goals apply.
export function smokeItems({ scenarios, suite }) {
  const names = suite ? suite.items.map((i) => i.scenario) : scenarios;
  return names.map((scenario) => ({ scenario, ...SMOKE }));
}

export async function resolveTargets(client, env, manifests, overrides = {}) {
  const targets = {};
  const missing = [];
  const errors = new Set();
  for (const m of manifests) {
    let found;
    for (const [name, target] of [[m.name, m.service], ...Object.values(m.sources ?? {}).map((s) => [s.api, s.api])]) {
      if (targets[name] || missing.includes(name)) continue;
      let url = overrides[name];
      if (url === undefined) {
        if (found === undefined) {
          found = await scenarioTargets(client, env, m.name);
          found.errors.forEach((e) => errors.add(e));
        }
        url = found.targets[target]?.[0];
      }
      if (url === undefined) missing.push(name);
      else targets[name] = url;
    }
  }
  if (missing.length > 0) {
    const why = errors.size > 0 ? ` (${[...errors].join('; ')})` : '';
    throw new Error(
      `no target for ${missing.join(', ')}: "${env}" has no catalog instance or selected Service for it${why}; pass --target <scenario or API>=<url>`,
    );
  }
  return targets;
}

export async function checkScenariosKnown(client, names) {
  const known = new Set((await client.get('/scenarios')).map((s) => s.name));
  const unknown = [...new Set(names)].filter((n) => !known.has(n));
  if (unknown.length > 0) {
    throw new Error(
      `the backend does not list ${unknown.join(', ')}: it reads scenarios at startup, so restart it, and run sh scripts/dev-kind.sh so the runner image has them too (a scenario in an external repo: sh scripts/dev-kind.sh --repo <path>)`,
    );
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls the run until it ends; past the timeout it stops the run and throws. */
export async function waitForRun(client, id, { intervalMs = 2000, timeoutMs = 600_000, wait = sleep, now = Date.now } = {}) {
  const deadline = now() + timeoutMs;
  for (;;) {
    const run = await client.get(`/runs/${id}`);
    if (ENDED.has(run.state)) return run;
    if (now() >= deadline) {
      await client.post(`/runs/${id}/stop`).catch(() => {});
      throw new Error(`run ${id} still ${run.state} after ${timeoutMs / 1000} s; asked the backend to stop it`);
    }
    await wait(intervalMs);
  }
}

/** `names[i]` is the scenario of run item i; `samplers` holds only the items whose scenario draws random values. */
export function summarize(run, results, samplers = [], names = []) {
  const failedGoals = results.flatMap((r) => r.goals.filter((g) => !g.ok).map((g) => ({ item: r.item, goal: g.goal, target: g.target, actual: g.actual })));
  const discovery = samplers.map((s) => ({ item: s.item, scenario: names[s.item], ...s.discovery }));
  const warnings = discovery
    .filter((d) => d.valid < TARGET_VALID)
    .map(
      (d) =>
        `${d.scenario}: discovery found ${d.valid} valid of ${d.probes} probes (${d.misses} misses, ${d.errors} errors), under the ${TARGET_VALID} it aims for. ` +
        'The target may lack data, so most of the load would land on misses and errors.',
    );
  return { id: run.id, state: run.state, verdict: run.verdict, reason: run.reason, failedGoals, discovery, warnings };
}

/** Checks, starts and waits for one smoke run; `readManifest(name)` reads the scenario's manifest. */
export async function runSmoke(client, { env, scenarios = [], suite, overrides, startedBy, readManifest, log = () => {}, wait }) {
  checkEnvironment(await client.get('/environments'), env);
  const items = smokeItems({ scenarios, suite });
  const names = [...new Set(items.map((i) => i.scenario))];
  await checkScenariosKnown(client, names);
  const targets = await resolveTargets(client, env, names.map(readManifest), overrides);
  const run = await client.post('/runs', { environment: env, items, targets, startedBy });
  log(`started run ${run.id} in ${env}: ${names.join(', ')} at ${SMOKE.rate} req/s for ${SMOKE.durationSec} s`);
  const ended = await waitForRun(client, run.id, wait);
  const { results, samplers } = await client.get(`/runs/${run.id}/results`);
  return summarize(ended, results, samplers, items.map((i) => i.scenario));
}
