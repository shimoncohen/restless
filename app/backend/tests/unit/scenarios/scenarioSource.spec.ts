import { readFileSync, cpSync, mkdtempSync, writeFileSync, mkdirSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import { ScenarioSource } from '@src/scenarios/scenarioSource';

const repoScenarios = path.resolve('../../scenarios');
const repoNames = readdirSync(repoScenarios, { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
  .map((d) => d.name)
  .sort();
const builtInProfiles = ['breakpoint', 'load', 'smoke', 'soak', 'spike', 'stress'];

const run = {
  runId: 'unit-1',
  items: [{ scenario: 'httpbin', profile: 'load', rate: 20, durationSec: 30 }],
  targets: { httpbin: 'http://httpbin.test' },
  safety: { errorRate: 0.2, p99Ms: 5000 },
};

const tempDirs: string[] = [];

function copyScenarios(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'restless-scenarios-'));
  tempDirs.push(dir);
  cpSync(repoScenarios, dir, { recursive: true });
  return dir;
}

describe('ScenarioSource', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('should have no repos, and null as the repo of every scenario, without a _repos folder', async () => {
    const source = await ScenarioSource.load(repoScenarios);

    expect(source.repos).toEqual([]);
    expect(source.repoOf('httpbin')).toBeNull();
  });

  it('should give the repos from _repos and the repo of each scenario they list', async () => {
    const dir = copyScenarios();
    mkdirSync(path.join(dir, '_repos'));
    writeFileSync(path.join(dir, 'version.txt'), '0.1.0\n');
    writeFileSync(path.join(dir, '_repos', 'team.yaml'), 'name: team\ngitUrl: https://git.test/team.git\nrunner: 0.1.3\n');
    writeFileSync(path.join(dir, '_repos', 'team.scenarios'), 'httpbin\n');

    const source = await ScenarioSource.load(dir);

    expect(source.repos).toEqual([{ name: 'team', gitUrl: 'https://git.test/team.git', runner: '0.1.3', scenarios: ['httpbin'] }]);
    expect(source.repoOf('httpbin')).toBe('team');
    expect(source.repoOf('httpbin-get')).toBeNull();
  });

  it('should fail to load when a repo marker is incompatible with the runner', async () => {
    const dir = copyScenarios();
    mkdirSync(path.join(dir, '_repos'));
    writeFileSync(path.join(dir, 'version.txt'), '0.1.0\n');
    writeFileSync(path.join(dir, '_repos', 'team.yaml'), 'name: team\ngitUrl: https://git.test/team.git\nrunner: 0.2.0\n');

    await expect(ScenarioSource.load(dir)).rejects.toThrow('_repos/team.yaml: built for runner 0.2.0, this deployment runs 0.1.0');
  });

  it('should list the repo scenarios and profiles', async () => {
    const source = await ScenarioSource.load(repoScenarios);

    expect(source.problems).toEqual([]);
    expect(source.manifests.map((m) => m.name)).toEqual(repoNames);
    expect(source.manifests.find((m) => m.name === 'httpbin')?.writeEnabled).toEqual(['POST /anything']);
    expect(source.profileNames).toEqual(expect.arrayContaining(builtInProfiles));
  });

  it('should tell which scenarios export a sampler', async () => {
    const source = await ScenarioSource.load(repoScenarios);

    expect(source.hasSampler('deliveries-api-writes')).toBe(true);
    expect(source.hasSampler('httpbin')).toBe(false);
    expect(source.hasSampler('unknown')).toBe(false);
  });

  it('should give the MiB per VU a manifest sets, and none for a scenario without or an unknown one', async () => {
    const dir = copyScenarios();
    writeFileSync(path.join(dir, 'deliveries-api-writes/manifest.yaml'), 'memoryPerVuMi: 4\n', { flag: 'a' });
    const source = await ScenarioSource.load(dir);

    expect(source.memoryPerVuMiOf('deliveries-api-writes')).toBe(4);
    expect(source.memoryPerVuMiOf('httpbin')).toBeUndefined();
    expect(source.memoryPerVuMiOf('unknown')).toBeUndefined();
  });

  it('should give the sources a scenario declares, and none for a scenario without or an unknown one', async () => {
    const source = await ScenarioSource.load(repoScenarios);

    expect(Object.keys(source.sourcesOf('deliveries-api-writes'))).toEqual(['zones']);
    expect(source.sourcesOf('deliveries-api-writes').zones?.api).toBe('zones-api');
    expect(source.sourcesOf('httpbin')).toEqual({});
    expect(source.sourcesOf('unknown')).toEqual({});
  });

  it('should give a source item a string label even when the answer has a number', async () => {
    const source = await ScenarioSource.load(repoScenarios);
    const def = { api: 'a', path: '/', items: 'list', id: 'id', label: 'n' };

    expect(source.itemsOf({ list: [{ id: 1, n: 7 }, { id: 'x' }] }, def)).toEqual([
      { id: 1, label: '7' },
      { id: 'x', label: 'x' },
    ]);
  });

  it('should fall back to the id when the label is neither a string nor a number', async () => {
    const source = await ScenarioSource.load(repoScenarios);
    const def = { api: 'a', path: '/', items: 'list', id: 'id', label: 'n' };

    expect(
      source
        .itemsOf(
          {
            list: [
              { id: 1, n: { a: 1 } },
              { id: 2, n: true },
              { id: 3, n: ['x'] },
            ],
          },
          def
        )
        .map((i) => i.label)
    ).toEqual(['1', '2', '3']);
  });

  it('should not detect a sampler that is exported with an export list', async () => {
    const dir = copyScenarios();
    const file = path.join(dir, 'deliveries-api-writes/requests.js');
    writeFileSync(file, readFileSync(file, 'utf8').replace('export const sampler', 'const sampler') + '\nexport { sampler };\n');

    expect((await ScenarioSource.load(dir)).hasSampler('deliveries-api-writes')).toBe(false);
  });

  it('should build k6 options with the scenarios own rules', async () => {
    const source = await ScenarioSource.load(repoScenarios);
    const options = source.buildOptions(run);

    expect(options.scenarios.item0).toMatchObject({ executor: 'ramping-arrival-rate', exec: 'iterate' });
    expect(() => source.buildOptions({ ...run, items: [{ ...run.items[0]!, profile: 'nope' }] })).toThrow('unknown profile "nope"');
  });

  it('should skip a scenario with a broken manifest and report it', async () => {
    const dir = copyScenarios();
    mkdirSync(path.join(dir, 'broken'));
    writeFileSync(path.join(dir, 'broken/manifest.yaml'), 'name: broken\n');
    mkdirSync(path.join(dir, 'empty'));

    const source = await ScenarioSource.load(dir);

    expect(source.manifests.map((m) => m.name)).toEqual(repoNames);
    expect(source.problems).toEqual([
      expect.stringMatching(/^broken\/manifest.yaml: .*must have required property 'service'/) as string,
      'empty: manifest.yaml is missing',
    ]);
  });

  it('should name the missing file when options.js cannot be loaded', async () => {
    const dir = copyScenarios();
    rmSync(path.join(dir, '_lib/options.js'));

    await expect(ScenarioSource.load(dir)).rejects.toThrow(`scenarios dir ${dir}: cannot load _lib/options.js: `);
  });

  it('should name the missing file when items.js cannot be loaded', async () => {
    const dir = copyScenarios();
    rmSync(path.join(dir, '_lib/items.js'));

    await expect(ScenarioSource.load(dir)).rejects.toThrow(`scenarios dir ${dir}: cannot load _lib/items.js: `);
  });

  it('should reject an items module without itemsFrom', async () => {
    const dir = copyScenarios();
    writeFileSync(path.join(dir, '_lib/items.js'), 'export const pathGet = () => undefined;\n');

    await expect(ScenarioSource.load(dir)).rejects.toThrow(`scenarios dir ${dir}: cannot load _lib/items.js: itemsFrom is not a function`);
  });

  it('should name the missing manifest schema', async () => {
    const dir = copyScenarios();
    rmSync(path.join(dir, '_schema/manifest.schema.json'));

    await expect(ScenarioSource.load(dir)).rejects.toThrow(`scenarios dir ${dir}: cannot load _schema/manifest.schema.json: `);
  });

  it("should give an item's goals and judge them with the scenarios' own rules", async () => {
    const source = await ScenarioSource.load(repoScenarios);
    const goals = source.itemGoals({ scenario: 'httpbin', profile: 'load', rate: 1, durationSec: 30, goals: { p95Ms: 100 } });

    expect(goals).toEqual({ p95Ms: 100, errorRate: 0.01, checkRate: 0.99 });
    expect(source.judgeGoals(goals, { p95Ms: 120, p99Ms: null, errorRate: 0, achievedRate: 1, checksRate: null })).toEqual([
      { goal: 'p95Ms', target: 100, actual: 120, ok: false },
      { goal: 'errorRate', target: 0.01, actual: 0, ok: true },
      { goal: 'checkRate', target: 0.99, actual: null, ok: true },
    ]);
    expect(source.abortDelaySec).toBe(10);
    expect(() => source.itemGoals({ scenario: 'nope', profile: 'load', rate: 1, durationSec: 30 })).toThrow('unknown scenario "nope"');
  });

  it('should name the safety thresholds the way k6 keys them in its summary', async () => {
    const source = await ScenarioSource.load(repoScenarios);

    const thresholds = source.safetyThresholds({ errorRate: 0.2, p99Ms: 5000 }, [{ profile: 'load' }, { profile: 'soak' }]);

    expect(thresholds['http_req_failed{phase:load}']).toMatchObject([{ threshold: 'rate<=0.2' }]);
    expect(thresholds['http_req_duration{scenario:item1}']).toMatchObject([{ threshold: 'p(99)<5000' }]);
    expect(Object.keys(thresholds)).toEqual(['http_req_failed{phase:load}', 'http_req_duration{scenario:item1}']);
  });

  it('should fall back to the p99 limit on every item when options.js has no safetyFor', async () => {
    const dir = copyScenarios();
    const file = path.join(dir, '_lib/options.js');
    writeFileSync(file, readFileSync(file, 'utf8').replace('export function safetyFor', 'function safetyFor'));
    const source = await ScenarioSource.load(dir);

    const thresholds = source.safetyThresholds({ errorRate: 0.2, p99Ms: 5000 }, [{ profile: 'load' }]);

    expect(Object.keys(thresholds)).toEqual(['http_req_failed{phase:load}', 'http_req_duration{phase:load}']);
    expect(thresholds['http_req_duration{phase:load}']).toMatchObject([{ threshold: 'p(99)<5000' }]);
  });

  it('should reject an options module without itemGoals, and a goals module without judgeGoals', async () => {
    const dir = copyScenarios();
    writeFileSync(path.join(dir, '_lib/options.js'), 'export const buildOptions = () => ({});\n');

    await expect(ScenarioSource.load(dir)).rejects.toThrow(`scenarios dir ${dir}: cannot load _lib/options.js: itemGoals is not a function`);

    // Node caches a module by its URL, so the goals case needs a fresh copy.
    const other = copyScenarios();
    writeFileSync(
      path.join(other, '_lib/goals.js'),
      'export const toThresholds = () => ({});\nexport const safetyThresholds = toThresholds;\nexport const mergeThresholds = toThresholds;\n'
    );

    await expect(ScenarioSource.load(other)).rejects.toThrow(`scenarios dir ${other}: cannot load _lib/goals.js: judgeGoals is not a function`);
  });

  it('should reject an options module without buildOptions', async () => {
    const dir = copyScenarios();
    writeFileSync(path.join(dir, '_lib/options.js'), 'export const buildOptions = 1;\n');

    await expect(ScenarioSource.load(dir)).rejects.toThrow(`scenarios dir ${dir}: cannot load _lib/options.js: buildOptions is not a function`);
  });

  it('should reject a profiles module without profiles', async () => {
    const dir = copyScenarios();
    writeFileSync(path.join(dir, '_profiles/index.js'), 'export const profiles = null;\n');

    await expect(ScenarioSource.load(dir)).rejects.toThrow(`scenarios dir ${dir}: cannot load _profiles/index.js: profiles is not an object`);
  });

  it('should report a manifest with a YAML syntax error and keep the others', async () => {
    const dir = copyScenarios();
    mkdirSync(path.join(dir, 'bad'));
    writeFileSync(path.join(dir, 'bad/manifest.yaml'), 'name: [unclosed\n');

    const source = await ScenarioSource.load(dir);

    expect(source.manifests.map((m) => m.name)).toEqual(repoNames);
    expect(source.problems).toEqual([expect.stringMatching(/^bad\/manifest.yaml: parse error: .+/) as string]);
    expect(source.problems[0]).not.toContain('\n');
  });

  it('should report a manifest whose name differs from its folder', async () => {
    const dir = copyScenarios();
    cpSync(path.join(dir, 'httpbin'), path.join(dir, 'other'), { recursive: true });

    const source = await ScenarioSource.load(dir);

    expect(source.manifests.map((m) => m.name)).toEqual(repoNames);
    expect(source.problems).toEqual(['other/manifest.yaml: name "httpbin" must match the folder name']);
  });

  it('should keep a manifest whose targets name its service and a source api, and report one naming anything else', async () => {
    const dir = copyScenarios();
    const manifest = readFileSync(path.join(dir, 'httpbin/manifest.yaml'), 'utf8');
    const selector = '\n    labels:\n      app.kubernetes.io/name: my-gateway\n    name: "*gateway*"\n';
    cpSync(path.join(dir, 'httpbin'), path.join(dir, 'other'), { recursive: true });
    writeFileSync(path.join(dir, 'httpbin/manifest.yaml'), `${manifest}\ntargets:\n  go-httpbin:${selector}`);
    writeFileSync(path.join(dir, 'other/manifest.yaml'), `${manifest.replace('name: httpbin', 'name: other')}\ntargets:\n  my-catalog:${selector}`);

    const source = await ScenarioSource.load(dir);

    expect(source.manifests.find((m) => m.name === 'httpbin')?.targets).toEqual({
      'go-httpbin': { labels: { 'app.kubernetes.io/name': 'my-gateway' }, name: '*gateway*' },
    });
    expect(source.manifests.map((m) => m.name)).toEqual(repoNames);
    expect(source.problems).toEqual(['other/manifest.yaml: targets "my-catalog" is neither the service nor the api of a source']);
  });

  it('should report a target selector without labels', async () => {
    const dir = copyScenarios();
    const file = path.join(dir, 'httpbin/manifest.yaml');
    writeFileSync(file, `${readFileSync(file, 'utf8')}\ntargets:\n  go-httpbin:\n    labels: {}\n`);

    const source = await ScenarioSource.load(dir);

    expect(source.manifests.map((m) => m.name)).not.toContain('httpbin');
    expect(source.problems).toEqual([expect.stringMatching(/^httpbin\/manifest.yaml: \/targets\/go-httpbin\/labels /) as string]);
  });
});
