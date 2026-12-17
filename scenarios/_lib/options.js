import { profiles } from '../_profiles/index.js';
import { DISCOVERY_CAP_MS, PROBE_TIMEOUT_MS } from './sampling.js';
import { toThresholds, safetyThresholds, mergeThresholds, LOAD_TAG } from './goals.js';

const TREND_STATS = ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'];
const DEFAULT_LATENCY_MS = 500;
// k6 default system tags minus `url`, which would record query-string auth tokens.
const SYSTEM_TAGS = ['proto', 'subproto', 'status', 'method', 'name', 'group', 'check', 'error', 'error_code', 'tls_version', 'scenario', 'service', 'expected_response'];

// The last discovery probe can still use up its timeout after the cap.
const REQUEST_TIMEOUT_SEC = PROBE_TIMEOUT_MS / 1000;
const SETUP_MARGIN_SEC = 30;
// The error rate of sampled requests: only a `classify` of 'error' counts, so http_req_failed would misjudge them.
export const ERROR_METRIC = 'restless_request_errors';
const toErrorMetric = (thresholds) => Object.fromEntries(Object.entries(thresholds).map(([k, v]) => [k.replace('http_req_failed', ERROR_METRIC), v]));

export const itemKey = (index) => `item${index}`;

const GOAL_CHECKS = {
  p95Ms: [(x) => x > 0, '> 0'],
  p99Ms: [(x) => x > 0, '> 0'],
  minRate: [(x) => x >= 0, '>= 0'],
  errorRate: [(x) => x >= 0 && x <= 1, 'within 0..1'],
  checkRate: [(x) => x >= 0 && x <= 1, 'within 0..1'],
};

const DEFAULT_MIX = { valid: 70, explore: 20, miss: 10 };
const SAMPLER_FUNCTIONS = ['explore', 'near', 'miss', 'classify', 'send'];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function checkGoals(goals, at, fail) {
  if (goals === undefined) return;
  if (!isObject(goals)) fail(`${at}: goals must be an object`);
  for (const [key, value] of Object.entries(goals)) {
    if (!own(GOAL_CHECKS, key)) fail(`${at}: unknown goal "${key}"`);
    if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${at}: ${key} must be a finite number`);
    const [ok, text] = GOAL_CHECKS[key];
    if (!ok(value)) fail(`${at}: ${key} must be ${text}`);
  }
}

function checkMix(mix, at, fail) {
  if (!isObject(mix)) fail(`${at}: mix must be an object`);
  let given = 0;
  let count = 0;
  for (const [key, value] of Object.entries(mix)) {
    if (!own(DEFAULT_MIX, key)) fail(`${at}: unknown mix field "${key}"`);
    if (value === undefined || value === null) continue;
    if (!Number.isInteger(value) || value < 0 || value > 100) fail(`${at}: mix.${key} must be a whole number from 0 to 100`);
    given += value;
    count += 1;
  }
  if (given > 100) fail(`${at}: mix adds up to ${given}, over 100`);
  if (count === 3 && given !== 100) fail(`${at}: mix must add up to 100 when all three are given, got ${given}`);
}

// Fields left empty share what the given ones leave, in the default ratio.
export function normalizeMix(mix) {
  const kinds = Object.keys(DEFAULT_MIX);
  const given = kinds.filter((k) => mix?.[k] !== undefined && mix[k] !== null);
  const empty = kinds.filter((k) => !given.includes(k));
  const left = 100 - given.reduce((sum, k) => sum + mix[k], 0);
  const weight = empty.reduce((sum, k) => sum + DEFAULT_MIX[k], 0);
  return Object.fromEntries(kinds.map((k) => [k, given.includes(k) ? mix[k] : (left * DEFAULT_MIX[k]) / weight]));
}

const isId = (v) => typeof v === 'string' || Number.isInteger(v);

function checkSources(item, manifest, targets, at, fail) {
  for (const [name, source] of Object.entries(manifest.sources ?? {})) {
    const url = own(targets, source.api) ? targets[source.api] : undefined;
    if (typeof url !== 'string') fail(`${at}: source "${name}": no target URL for "${source.api}" in targets`);
    if (!/^https?:\/\/\S+$/.test(url)) fail(`${at}: target for "${source.api}" must be an http(s) URL`);
  }
  if (item.values === undefined) return;
  if (!isObject(item.values)) fail(`${at}: values must be an object`);
  for (const [param, ids] of Object.entries(item.values)) {
    if (manifest.params?.[param]?.type !== 'source') fail(`${at}: values.${param}: not a source param of ${item.scenario}`);
    if (!Array.isArray(ids) || ids.length === 0 || !ids.every(isId)) fail(`${at}: values.${param} must be a non-empty list of ids`);
  }
}

function checkSampler(item, entry, at, fail) {
  const { module } = entry;
  const file = `${item.scenario}/requests.js`;
  if (module.sampler === undefined) {
    if (item.mix !== undefined) fail(`${at}: ${item.scenario} has no sampler, so mix does not apply`);
    if (typeof module.iterate !== 'function') fail(`${at}: ${file} must export iterate()`);
    return;
  }
  const missing = SAMPLER_FUNCTIONS.filter((f) => typeof module.sampler[f] !== 'function');
  if (missing.length > 0) fail(`${at}: ${file} sampler must export ${missing.join(', ')} as functions`);
  if (typeof module.setup === 'function') fail(`${at}: ${file} cannot have both sampler and setup()`);
  if (item.mix !== undefined) checkMix(item.mix, at, fail);
}

export function validateRun(run, registry) {
  const fail = (message) => {
    throw new Error(`invalid run config: ${message}`);
  };
  if (!run || typeof run.runId !== 'string' || run.runId === '') fail('runId is required');
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(run.runId)) fail('runId must match [A-Za-z0-9._-]{1,64}');
  if (!Array.isArray(run.items) || run.items.length === 0) fail('items must be a non-empty list');
  if (!run.safety || run.safety.errorRate === undefined || run.safety.p99Ms === undefined) fail('safety.errorRate and safety.p99Ms are required');
  const { errorRate, p99Ms } = run.safety;
  if (typeof errorRate !== 'number' || !(errorRate > 0 && errorRate <= 1)) fail('safety.errorRate must be a number in (0, 1]');
  if (typeof p99Ms !== 'number' || !Number.isFinite(p99Ms) || p99Ms <= 0) fail('safety.p99Ms must be a finite number > 0');
  checkGoals(run.overall, 'overall', fail);

  run.items.forEach((item, i) => {
    const at = `items[${i}]`;
    if (!isObject(item)) fail(`${at} must be an object`);
    const entry = own(registry, item.scenario) ? registry[item.scenario] : undefined;
    if (!entry) fail(`${at}: unknown scenario "${item.scenario}"`);
    if (!own(profiles, item.profile)) fail(`${at}: unknown profile "${item.profile}"`);
    if (!Number.isInteger(item.rate) || item.rate < 1) fail(`${at}: rate must be an integer >= 1`);
    if (!Number.isInteger(item.durationSec) || item.durationSec < 1) fail(`${at}: durationSec must be an integer >= 1`);
    if (item.profile !== 'smoke' && item.profile !== 'soak' && item.durationSec < 10) fail(`${at}: profile "${item.profile}" needs durationSec >= 10`);
    if (item.profile === 'spike' && item.rate < 10) fail(`${at}: profile "spike" needs rate >= 10`);
    const target = run.targets && own(run.targets, item.scenario) ? run.targets[item.scenario] : undefined;
    if (typeof target !== 'string') fail(`${at}: no target URL for "${item.scenario}" in targets`);
    if (!/^https?:\/\/\S+$/.test(target)) fail(`${at}: target for "${item.scenario}" must be an http(s) URL`);
    checkSources(item, entry.manifest, run.targets, at, fail);
    checkGoals(item.goals, `${at}.goals`, fail);
    checkGoals(entry.manifest.goals, `${at}.goals`, fail);
    checkSampler(item, entry, at, fail);
    if ((entry.manifest.writeEnabled ?? []).length > 0 && typeof entry.module.teardown !== 'function') {
      fail(`${at}: ${item.scenario} enables writes but requests.js has no teardown()`);
    }
  });
}

// `items` is the run's item list: the p99 limit covers every item that is not a load item.
export function safetyFor(safety, items) {
  return safetyThresholds(safety, items.flatMap((item, i) => (item.profile === 'load' ? [] : [itemKey(i)])));
}

// Manifest goals overridden by the item's; a breakpoint ramps from 0, so it always misses minRate early on.
export function itemGoals(item, manifest) {
  const goals = { ...manifest.goals, ...item.goals };
  if (item.profile === 'breakpoint') delete goals.minRate;
  return goals;
}

// k6 splits each scenario's maxVUs across pods, so a slow target would grow every pod past its memory; the cap is
// shared in proportion to the pre-allocated VUs, and past it k6 reports dropped_iterations instead.
function capMaxVus(scenarios, cap) {
  const items = Object.values(scenarios);
  const pre = items.reduce((sum, s) => sum + s.preAllocatedVUs, 0);
  for (const s of items) s.maxVUs = Math.min(s.maxVUs, Math.max(s.preAllocatedVUs, Math.floor((cap * s.preAllocatedVUs) / pre)));
}

// goals: false keeps only the safety limits, for multi-pod runs whose goals the backend judges on merged results.
export function buildOptions(run, registry, { goals = true, startGraceSec } = {}) {
  validateRun(run, registry);
  const scenarios = {};
  let thresholds = {};
  const hasSampler = run.items.some((item) => registry[item.scenario].module.sampler);

  run.items.forEach((item, i) => {
    const key = itemKey(i);
    const { manifest } = registry[item.scenario];
    const latencyMs = manifest.expectedLatencyMs ?? DEFAULT_LATENCY_MS;
    scenarios[key] = { ...profiles[item.profile]({ rate: item.rate, durationSec: item.durationSec, latencyMs }), exec: 'iterate', tags: LOAD_TAG };
    // One iteration of a flow sends flowSteps requests, so stretching k6's rate window by the same factor keeps the
    // rate, the safety cap and pod sizing in requests per second.
    if (manifest.flowSteps) scenarios[key].timeUnit = `${manifest.flowSteps}s`;

    if (!goals) return;
    const abortOnFail = item.profile === 'breakpoint';
    const { errorRate, ...rest } = itemGoals(item, manifest);
    thresholds = mergeThresholds(thresholds, toThresholds(rest, { scenario: key, abortOnFail }));
    if (errorRate === undefined) return;
    const errorGoal = toThresholds({ errorRate }, { scenario: key, abortOnFail });
    thresholds = mergeThresholds(thresholds, registry[item.scenario].module.sampler ? toErrorMetric(errorGoal) : errorGoal);
  });

  if (run.pods !== undefined && run.maxVusPerPod !== undefined) capMaxVus(scenarios, run.pods * run.maxVusPerPod);

  if (goals) {
    const overall = toThresholds(run.overall ?? {});
    thresholds = mergeThresholds(thresholds, hasSampler ? mergeThresholds(overall, toErrorMetric(toThresholds({ errorRate: run.overall?.errorRate }))) : overall);
  }
  const safety = safetyFor(run.safety, run.items);
  thresholds = mergeThresholds(thresholds, hasSampler ? mergeThresholds(safety, toErrorMetric(Object.fromEntries(Object.entries(safety).filter(([k]) => k.startsWith('http_req_failed'))))) : safety);
  const options = { scenarios, thresholds, summaryTrendStats: TREND_STATS, systemTags: SYSTEM_TAGS };
  // k6's 60 s defaults are shorter than the handoff waits, which last up to startGraceSec.
  if (hasSampler) {
    // main.js reads each source of a sampler scenario once, before discovery, each read allowed REQUEST_TIMEOUT_SEC.
    const samplerScenarios = new Set(run.items.map((item) => item.scenario).filter((name) => registry[name].module.sampler));
    const reads = [...samplerScenarios].reduce((n, name) => n + Object.keys(registry[name].manifest.sources ?? {}).length, 0);
    options.setupTimeout = `${DISCOVERY_CAP_MS / 1000 + REQUEST_TIMEOUT_SEC + SETUP_MARGIN_SEC + reads * REQUEST_TIMEOUT_SEC + (startGraceSec ?? 0)}s`;
  }
  if (startGraceSec !== undefined) {
    if (!(Number.isFinite(startGraceSec) && startGraceSec > 0)) throw new Error(`startGraceSec must be a positive number, got ${startGraceSec}`);
    if (!hasSampler) options.setupTimeout = `${startGraceSec + 30}s`;
    options.teardownTimeout = `${startGraceSec + 60}s`;
  }
  return options;
}
