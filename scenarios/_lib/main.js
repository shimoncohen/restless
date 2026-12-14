import exec from 'k6/execution';
import { sleep } from 'k6';
import { Counter, Gauge, Rate } from 'k6/metrics';
import { registry } from '../_registry.js';
import { buildOptions, itemKey, normalizeMix, ERROR_METRIC } from './options.js';
import { makeContext } from './context.js';
import { makeLive } from './live.js';
import { rng, paramsFrom, checkParams } from './values.js';
import { discover, sampleRequest } from './sampling.js';
import { loadSources, prepareSources, checkValues, pickedFor, checkSetupSize, sharedSources } from './sources.js';
import { handoffFromEnv, setupOnce, teardownOnce } from './handoff.js';

if (!__ENV.RESTLESS_RUN) throw new Error('RESTLESS_RUN is not set: pass the run config as JSON');
const cfg = JSON.parse(__ENV.RESTLESS_RUN);

if (__ENV.RESTLESS_GOALS && __ENV.RESTLESS_GOALS !== 'off') throw new Error('RESTLESS_GOALS must be empty or "off"');

const handoff = handoffFromEnv(__ENV);
export const options = buildOptions(cfg, registry, { goals: __ENV.RESTLESS_GOALS !== 'off', startGraceSec: handoff?.startGraceSec });

const itemsByKey = Object.fromEntries(cfg.items.map((item, i) => [itemKey(i), item]));
const names = [...new Set(cfg.items.map((item) => item.scenario))];
const live = makeLive(cfg);
const contexts = Object.fromEntries(names.map((n) => [n, makeContext(cfg, n, registry[n].manifest, live)]));
const samplerNames = names.filter((n) => registry[n].module.sampler);
samplerNames.forEach((n) => checkParams(registry[n].manifest));
// With a sources file (the backend writes one per run) the items sit in SharedArrays; without it (run-local.sh,
// docker compose, `k6 inspect`) setup loads them and they travel with the setup data.
const shared = __ENV.RESTLESS_SOURCES_FILE ? sharedSources(__ENV.RESTLESS_SOURCES_FILE, Object.fromEntries(samplerNames.map((n) => [n, registry[n].manifest]))) : undefined;
const views = {};
const loadedView = ({ sources, boxes = {}, stats = {} }) => ({ sources, index: Object.fromEntries(Object.entries(boxes).map(([name, b]) => [name, { boxes: b }])), stats });
function sourcesOf(scenario, data) {
  if (!shared) {
    const d = discoveryOf(data, scenario);
    return loadedView({ sources: d.sources, boxes: d.boxes, stats: d.sourceStats });
  }
  views[scenario] ??= (() => {
    const entries = Object.entries(shared[scenario]);
    const index = Object.fromEntries(entries.map(([name, s]) => [name, s.meta[0]]));
    return { sources: Object.fromEntries(entries.map(([name, s]) => [name, s.items])), index, stats: Object.fromEntries(entries.map(([name]) => [name, index[name].stats])) };
  })();
  return views[scenario];
}
const params = {};
const paramsOf = (key, scenario, data) => {
  const { sources, index } = sourcesOf(scenario, data);
  return (params[key] ??= paramsFrom(registry[scenario].manifest, sources, itemsByKey[key].values, index));
};
const KINDS = ['valid', 'explore', 'miss'];
const DISCOVERY = ['probes', 'valid', 'misses', 'errors'];
const SOURCE_COUNTS = ['items', 'dropped'];
const metricName = (name) => name.replace(/[^A-Za-z0-9_]/g, '_');
const sampled = {};
const classifiedErrors = samplerNames.length > 0 ? new Rate(ERROR_METRIC) : undefined;
const discoveryOf = (data, scenario) => {
  if (!data?.[scenario]?.pool) throw new Error(`no discovery data for "${scenario}": the setup data from pod 0 did not include it`);
  return data[scenario];
};
cfg.items.forEach((item, i) => {
  if (!samplerNames.includes(item.scenario)) return;
  const key = itemKey(i);
  sampled[key] = {
    scenario: item.scenario,
    mix: normalizeMix(item.mix),
    kinds: Object.fromEntries(KINDS.map((k) => [k, new Counter(`${key}_kind_${k}`)])),
    discovery: Object.fromEntries(DISCOVERY.map((d) => [d, new Gauge(`${key}_discovery_${d}`)])),
    sourceItems: Object.fromEntries(Object.keys(registry[item.scenario].manifest.sources ?? {}).map((name) => [name, Object.fromEntries(SOURCE_COUNTS.map((c) => [c, new Gauge(`${key}_source_${metricName(name)}_${c}`)]))])),
  };
});
// k6 gives each VU its own copy of this module, so these generators are per VU.
const pod = __ENV.JOB_COMPLETION_INDEX ?? 0;
const rngs = {};
const rngFor = (key) => {
  if (!rngs[key]) rngs[key] = rng(`${cfg.runId}:${pod}:${key}:${exec.vu.idInTest}`);
  return rngs[key];
};
const hasSetup = names.some((n) => registry[n].module.setup || registry[n].module.sampler);
const hasTeardown = names.some((n) => registry[n].module.teardown);

export function setup() {
  const data = setupOnce(
    handoff,
    () => {
      const found = {};
      for (const n of names) {
        const { sampler, setup: scenarioSetup } = registry[n].module;
        if (sampler) {
          const { manifest } = registry[n];
          const mine = cfg.items.filter((item) => item.scenario === n);
          let view;
          let own = {};
          if (shared) view = sourcesOf(n);
          else {
            const { sources, stats, droppedIds, boxes } = prepareSources(manifest, loadSources(cfg, manifest));
            mine.forEach((item) => checkValues(manifest, sources, item.values, droppedIds));
            view = loadedView({ sources, boxes, stats });
            own = { sources, sourceStats: stats, boxes };
          }
          const discoveryParams = paramsFrom(manifest, view.sources, pickedFor(mine), view.index);
          found[n] = { ...discover({ sampler, ctx: contexts[n], params: discoveryParams, rng: rng(`${cfg.runId}:discovery`), sleep, now: Date.now }), ...own };
        }
        else if (scenarioSetup) found[n] = scenarioSetup(contexts[n]);
      }
      if (handoff?.pods > 1) checkSetupSize(found);
      return found;
    },
    hasSetup,
  );
  for (const s of Object.values(sampled)) {
    const d = discoveryOf(data, s.scenario);
    for (const k of DISCOVERY) s.discovery[k].add(d[k]);
    for (const [name, counts] of Object.entries(s.sourceItems)) for (const c of SOURCE_COUNTS) counts[c].add(sourcesOf(s.scenario, data).stats[name]?.[c] ?? 0);
  }
  return data;
}

export function iterate(data) {
  const item = itemsByKey[exec.scenario.name];
  const { module } = registry[item.scenario];
  live.enter(exec.scenario.name, Boolean(module.sampler));
  try {
    if (!module.sampler) return module.iterate(contexts[item.scenario], data[item.scenario]);
    const key = exec.scenario.name;
    const ctx = contexts[item.scenario];
    const out = sampleRequest({ sampler: module.sampler, ctx, params: paramsOf(key, item.scenario, data), rng: rngFor(key), pool: discoveryOf(data, item.scenario).pool, poolItems: discoveryOf(data, item.scenario).poolItems, mix: sampled[key].mix });
    sampled[key].kinds[out.kind].add(1);
    classifiedErrors.add(out.error);
    live.failure(out.error);
    ctx.check(out.res, { 'request is not an error': () => !out.error });
  } finally {
    live.enter(undefined);
  }
}

export function teardown(data) {
  teardownOnce(
    handoff,
    () => {
      for (const n of names) {
        if (registry[n].module.teardown) registry[n].module.teardown(contexts[n], data[n]);
      }
    },
    hasTeardown,
  );
}

const count = (m, name) => m[name]?.values?.count ?? 0;

// The achieved mix comes from per-kind counters, because handleSummary does not share memory with the VUs.
function samplerReport(m) {
  const report = {};
  for (const [key, s] of Object.entries(sampled)) {
    const counts = Object.fromEntries(KINDS.map((k) => [k, count(m, `${key}_kind_${k}`)]));
    const total = KINDS.reduce((sum, k) => sum + counts[k], 0);
    const achieved = Object.fromEntries(KINDS.map((k) => [k, total === 0 ? 0 : Math.round((counts[k] / total) * 1000) / 10]));
    const discovery = Object.fromEntries(DISCOVERY.map((d) => [d, m[`${key}_discovery_${d}`]?.values?.value ?? 0]));
    const sourceItems = Object.fromEntries(Object.keys(s.sourceItems).map((name) => [name, Object.fromEntries(SOURCE_COUNTS.map((c) => [c, m[`${key}_source_${metricName(name)}_${c}`]?.values?.value ?? 0]))]));
    report[key] = { scenario: s.scenario, discovery: Object.keys(sourceItems).length > 0 ? { ...discovery, sourceItems } : discovery, requested: s.mix, achieved, counts };
  }
  return report;
}

export function handleSummary(summary) {
  const dir = __ENV.RESTLESS_RESULTS_DIR || '/results';
  const m = summary.metrics;
  const reqs = m.http_reqs?.values?.count ?? 0;
  const p95 = m.http_req_duration?.values?.['p(95)']?.toFixed(1) ?? 'n/a';
  const failed = Object.entries(m).flatMap(([metric, v]) =>
    Object.entries(v.thresholds ?? {})
      .filter(([, t]) => t.ok === false)
      .map(([rule]) => `goal failed: ${metric} ${rule}\n`),
  );
  const report = samplerReport(m);
  const sampledLines = Object.entries(report).map(
    ([key, r]) =>
      `${key} ${r.scenario}: discovery ${r.discovery.probes} probes, ${r.discovery.valid} valid, ${r.discovery.misses} misses, ${r.discovery.errors} errors; mix valid ${r.achieved.valid}% explore ${r.achieved.explore}% miss ${r.achieved.miss}%\n`,
  );
  return {
    [`${dir}/summary.json`]: JSON.stringify(Object.keys(report).length > 0 ? { ...summary, restless: { samplers: report } } : summary),
    stdout: `restless run ${cfg.runId}: ${reqs} requests, p95 ${p95} ms\n${sampledLines.join('')}${failed.join('')}`,
  };
}
