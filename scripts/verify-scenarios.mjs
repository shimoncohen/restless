// Usage: node scripts/verify-scenarios.mjs [--repo <scenario repo>]
// Checks this repo's scenarios, or with --repo a scenario repo's staged on this repo's runner files (no registry,
// suite or example checks: those belong to this repo). Exit codes: 0 ok, 1 problems found, 2 usage.
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkK6, checkBackend } from './lib/verify-checks.mjs';
import { readYaml, checkSuite, checkScenarioFiles, scenarioJsFiles, stubRegistry } from './lib/manifests.mjs';
import { loadScenarios, renderRegistry, REGISTRY_PATH, SCENARIOS_ROOT } from './lib/registry.mjs';
import { stageRepo } from './lib/stage.mjs';
import { profiles } from '../scenarios/_profiles/index.js';
import { validateRun } from '../scenarios/_lib/options.js';

// The runner image sets K6_BIN and ships no Dockerfile.
const k6Image = () => {
  const dockerfile = readFileSync(fileURLToPath(new URL('../Dockerfile', import.meta.url)), 'utf8');
  const found = dockerfile.match(/^COPY --from=(grafana\/k6:\S+)/m);
  if (!found) throw new Error("k6 image not found in Dockerfile's COPY --from line");
  return found[1];
};
const K6_IMAGE = process.env.K6_IMAGE ?? (process.env.K6_BIN ? undefined : k6Image());

async function verify(root, repoMode) {
  const problems = [];
  const { entries, problems: manifestProblems } = loadScenarios(root);
  problems.push(...manifestProblems);
  for (const { name, manifest } of entries) {
    problems.push(...checkScenarioFiles(name, manifest, (file) => readFileSync(join(root, name, file), 'utf8'), scenarioJsFiles(join(root, name))));
  }

  // The runner image (K6_BIN set) has no backend to check against.
  const backendSrc = fileURLToPath(new URL('../app/backend/src/scenarios/', import.meta.url));
  if (existsSync(backendSrc) || !process.env.K6_BIN) {
    const backend = await checkBackend({
      distFile: fileURLToPath(new URL('../app/backend/dist/scenarios/scenarioSource.js', import.meta.url)),
      srcDir: backendSrc,
      root,
      entries,
      knownProblems: problems,
    });
    problems.push(...backend.problems);
    for (const w of backend.warnings) console.warn(`warning: ${w}`);
  }

  // A scenario repo builds its registry in its Docker build.
  if (!repoMode && (!existsSync(REGISTRY_PATH) || readFileSync(REGISTRY_PATH, 'utf8') !== renderRegistry(entries))) {
    problems.push('_registry.js is out of date: run npm run scenarios:registry');
  }

  checkProfiles(root, problems);
  const scenarioSet = new Set(entries.map((e) => e.name));
  const profileSet = new Set(Object.keys(profiles));
  const registry = stubRegistry(entries, (name) => (existsSync(join(root, name, 'requests.js')) ? readFileSync(join(root, name, 'requests.js'), 'utf8') : ''));
  const checkRun = (label, run) => {
    try {
      validateRun(run, registry);
    } catch (err) {
      problems.push(`${label}: ${err.message}`);
    }
  };

  // The shared suites and examples name this repo's scenarios, which a scenario repo does not hold.
  if (!repoMode) {
    checkSuites({ root, scenarioSet, profileSet, entries, problems, checkRun });
    checkExamples(checkRun);
  }

  // The profiles belong to the platform and are checked there; a repo with no scenario has nothing to probe them with.
  if (repoMode && entries.length === 0) console.log('note: no scenarios in the repo yet, so k6 was not run');
  else problems.push(...checkK6Probe(root, entries, profileSet));
  return { problems, entries, profileCount: profileSet.size };
}

function checkK6Probe(root, entries, profileSet) {
  function inspect(run, env = []) {
    const args = ['inspect', '--execution-requirements', '-e', `RESTLESS_RUN=${JSON.stringify(run)}`, ...env.flatMap((e) => ['-e', e])];
    return process.env.K6_BIN
      ? spawnSync(process.env.K6_BIN, [...args, join(root, '_lib/main.js')], { encoding: 'utf8' })
      : spawnSync(process.env.DOCKER_BIN ?? 'docker', ['run', '--rm', '--network', 'none', '-v', `${root}:/scenarios:ro`, K6_IMAGE, ...args, '/scenarios/_lib/main.js'], {
          encoding: 'utf8',
        });
  }

  const notFound = process.env.K6_BIN ? `k6 not found at K6_BIN (${process.env.K6_BIN})` : 'docker not found: install it or set K6_BIN to a k6 binary';
  return checkK6({ entries, profileNames: [...profileSet], inspect, notFound });
}

function checkProfiles(root, problems) {
  const profileFiles = readdirSync(join(root, '_profiles'))
    .filter((f) => f.endsWith('.js') && f !== 'index.js' && !f.startsWith('_'))
    .map((f) => f.slice(0, -3));
  for (const f of profileFiles) if (!profiles[f]) problems.push(`_profiles/${f}.js is not registered in _profiles/index.js`);
  for (const p of Object.keys(profiles)) if (!profileFiles.includes(p)) problems.push(`_profiles/index.js lists "${p}" but _profiles/${p}.js is missing`);
}

function checkSuites({ root, scenarioSet, profileSet, entries, problems, checkRun }) {
  const suitesDir = join(root, '_suites');
  if (!existsSync(suitesDir)) return;
  for (const f of readdirSync(suitesDir).filter((x) => x.endsWith('.yaml'))) {
    const suite = readYaml(join(suitesDir, f));
    const found = checkSuite(f, suite, scenarioSet, profileSet);
    problems.push(...found);
    if (found.length > 0) continue;
    checkRun(`_suites/${f}`, {
      runId: 'verify',
      items: suite.items,
      overall: suite.overall,
      targets: Object.fromEntries(entries.flatMap(({ name, manifest }) => [name, ...Object.values(manifest.sources ?? {}).map((s) => s.api)]).map((t) => [t, 'http://localhost'])),
      safety: { errorRate: 0.5, p99Ms: 60000 },
    });
  }
}

function checkExamples(checkRun) {
  const examplesDir = fileURLToPath(new URL('../examples/', import.meta.url));
  if (!existsSync(examplesDir)) return;
  for (const f of readdirSync(examplesDir).filter((x) => x.endsWith('.json'))) {
    checkRun(`examples/${f}`, JSON.parse(readFileSync(join(examplesDir, f), 'utf8')));
  }
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({ options: { repo: { type: 'string' } } }));
  } catch (err) {
    console.error(`${err.message}\nusage: node scripts/verify-scenarios.mjs [--repo <scenario repo>]`);
    return 2;
  }
  if (values.repo === '') {
    console.error('--repo needs a path\nusage: node scripts/verify-scenarios.mjs [--repo <scenario repo>]');
    return 2;
  }
  let staged;
  try {
    staged = values.repo ? stageRepo(values.repo) : undefined;
  } catch (err) {
    console.error(err.message);
    return 2;
  }
  try {
    const { problems, entries, profileCount } = await verify(staged ? join(staged.dir, 'scenarios') : SCENARIOS_ROOT, Boolean(staged));
    if (problems.length > 0) {
      console.error(`scenarios:verify found ${problems.length} problem(s):\n- ${problems.join('\n- ')}`);
      return 1;
    }
    console.log(`scenarios:verify passed: ${entries.length} scenario(s), ${profileCount} profile(s)`);
    return 0;
  } finally {
    staged?.cleanup();
  }
}

process.exitCode = await main();
