import { describe, it, expect } from 'vitest';
import { checkManifest, checkSuite, checkScenarioFiles, scenarioJsFiles, stubRegistry } from '../scripts/lib/manifests.mjs';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadScenarios, SCENARIOS_ROOT } from '../scripts/lib/registry.mjs';
import { validateRun } from '../scenarios/_lib/options.js';
import { specHash } from '../scripts/lib/spec.mjs';

const valid = {
  name: 'orders',
  service: 'orders-api',
  source: 'openapi',
  specHash: 'abc123',
  endpoints: [
    { method: 'GET', path: '/orders' },
    { method: 'POST', path: '/orders' },
  ],
  writeEnabled: ['POST /orders'],
  goals: { p95Ms: 300, errorRate: 0.01 },
};
const files = new Set(['manifest.yaml', 'requests.js', 'spec.snapshot.json']);

describe('checkManifest', () => {
  it('accepts a valid manifest', () => {
    expect(checkManifest('orders', valid, files)).toEqual([]);
  });

  it('rejects a p95 goal below expectedLatencyMs, which every run would fail', () => {
    const problems = checkManifest('orders', { ...valid, expectedLatencyMs: 5000, goals: { p95Ms: 500 } }, files);
    expect(problems).toEqual([expect.stringMatching(/^orders\/manifest\.yaml: goals\.p95Ms 500 is below expectedLatencyMs 5000/)]);
  });

  it('accepts a p95 goal equal to expectedLatencyMs, and either one alone', () => {
    expect(checkManifest('orders', { ...valid, expectedLatencyMs: 300 }, files)).toEqual([]);
    expect(checkManifest('orders', { ...valid, expectedLatencyMs: 300, goals: { errorRate: 0.01 } }, files)).toEqual([]);
    expect(checkManifest('orders', valid, files)).toEqual([]);
  });

  it('accepts targets for the service and a source api, and rejects any other name or a selector without labels', () => {
    const sources = { zones: { api: 'catalog-api', path: '/zones', items: 'items', id: 'id' } };
    const selector = { labels: { 'app.kubernetes.io/name': 'nginx' }, name: '*catalog-nginx*' };
    expect(checkManifest('orders', { ...valid, sources, targets: { 'orders-api': selector, 'catalog-api': selector } }, files)).toEqual([]);
    expect(checkManifest('orders', { ...valid, targets: { 'my-catalog': selector } }, files)).toEqual([
      'orders/manifest.yaml: targets "my-catalog" is neither the service nor the api of a source',
    ]);
    expect(checkManifest('orders', { ...valid, targets: { 'orders-api': { labels: {} } } }, files)).toEqual([
      expect.stringMatching(/^orders\/manifest\.yaml: \/targets\/orders-api\/labels /),
    ]);
    expect(checkManifest('orders', { ...valid, targets: { 'orders-api': { ...selector, protocol: 'tcp' } } }, files).length).toBeGreaterThan(0);
  });

  it('accepts a target port by name or number, and rejects an empty name, 0, a fraction and a number over 65535', () => {
    const selector = { labels: { 'app.kubernetes.io/name': 'nginx' } };
    const withPort = (port) => checkManifest('orders', { ...valid, targets: { 'orders-api': { ...selector, port } } }, files);
    expect(withPort('http-api')).toEqual([]);
    expect(withPort(8080)).toEqual([]);
    for (const port of ['', 0, 80.5, 70000]) expect(withPort(port), String(port)).not.toEqual([]);
  });

  it('reports schema errors with the file path', () => {
    const problems = checkManifest('orders', { ...valid, goals: { p95Ms: -1 } }, files);
    expect(problems[0]).toMatch(/^orders\/manifest\.yaml: \/goals\/p95Ms/);
  });

  it('accepts every param type and rejects a malformed one', () => {
    const params = {
      kind: { type: 'enum', values: ['a', 'b'] },
      depth: { type: 'number', min: 0, max: 1 },
      count: { type: 'int', min: 1, max: 5 },
      items: { type: 'list', min: 1, max: 250 },
      point: { type: 'geo', minLat: -10, maxLat: 10, nearDeg: 0.05 },
    };
    expect(checkManifest('orders', { ...valid, params }, files)).toEqual([]);
    for (const bad of [{ type: 'enum' }, { type: 'int', min: 1 }, { type: 'int', min: 1.5, max: 3 }, { type: 'list', min: 1, max: 2.5 }, { type: 'geo', minLat: 91 }, { type: 'color' }]) {
      expect(checkManifest('orders', { ...valid, params: { x: bad } }, files).length).toBeGreaterThan(0);
    }
  });

  it('rejects a value source name that is not letters, digits and underscores', () => {
    const source = { api: 'c', path: '/p', items: 'i', id: 'id' };
    expect(checkManifest('orders', { ...valid, sources: { catalog_products: source } }, files)).toEqual([]);
    expect(checkManifest('orders', { ...valid, sources: { 'catalog-products': source } }, files).length).toBeGreaterThan(0);
  });

  it('accepts source auth in a header or the query, and rejects any other place, a missing name or an extra key', () => {
    const base = { api: 'c', path: '/p', items: 'i', id: 'id' };
    const check = (auth) => checkManifest('orders', { ...valid, sources: { p: { ...base, auth } } }, files);
    expect(check({ in: 'header', name: 'x-api-key' })).toEqual([]);
    expect(check({ in: 'query', name: 'token' })).toEqual([]);
    for (const bad of [{ in: 'cookie', name: 'x' }, { in: 'header' }, { name: 'x' }, { in: 'header', name: '' }, { in: 'header', name: 'x', value: 'y' }]) {
      expect(check(bad).length).toBeGreaterThan(0);
    }
  });

  it('requires specHash for openapi sources', () => {
    const { specHash, ...rest } = valid;
    expect(checkManifest('orders', rest, files).join('\n')).toMatch(/specHash/);
  });

  it('requires the folder name to match', () => {
    expect(checkManifest('other', valid, files)).toContain('other/manifest.yaml: name "orders" must match the folder name');
  });

  it('rejects writeEnabled entries that are not endpoints or are reads', () => {
    const m = { ...valid, writeEnabled: ['DELETE /orders', 'GET /orders'] };
    expect(checkManifest('orders', m, files)).toEqual([
      'orders/manifest.yaml: writeEnabled "DELETE /orders" is not in endpoints',
      'orders/manifest.yaml: writeEnabled "GET /orders" is a read, not a write',
    ]);
  });

  it('requires requests.js, and spec.snapshot.json for openapi sources', () => {
    expect(checkManifest('orders', valid, new Set(['manifest.yaml']))).toEqual([
      'orders: requests.js is missing',
      'orders: spec.snapshot.json is missing (source is openapi)',
    ]);
  });
});

describe('checkSuite', () => {
  const scenarios = new Set(['orders']);
  const profileNames = new Set(['load', 'smoke']);
  const suite = { name: 'peak', items: [{ scenario: 'orders', profile: 'load', rate: 10, durationSec: 60 }] };

  it('accepts a valid suite', () => {
    expect(checkSuite('peak.yaml', suite, scenarios, profileNames)).toEqual([]);
  });

  it('reports unknown scenarios and profiles', () => {
    const bad = { name: 'peak', items: [{ scenario: 'nope', profile: 'warp', rate: 10, durationSec: 60 }] };
    expect(checkSuite('peak.yaml', bad, scenarios, profileNames)).toEqual([
      '_suites/peak.yaml: items[0] unknown scenario "nope"',
      '_suites/peak.yaml: items[0] unknown profile "warp"',
    ]);
  });

  it('reports schema errors', () => {
    expect(checkSuite('peak.yaml', { name: 'peak', items: [] }, scenarios, profileNames)[0]).toMatch(/^_suites\/peak\.yaml: \/items/);
  });
});

describe('checkScenarioFiles', () => {
  const snapshot = { openapi: '3.0.1', paths: { '/orders': { get: {}, post: {} } } };
  const requests = '// restless:begin GET /orders\nexport function iterate() {}\n// restless:end GET /orders\n';
  const read = (files) => (file) => {
    if (!(file in files)) throw new Error(`ENOENT: ${file}`);
    return files[file];
  };

  it('rejects a manifest with sources whose requests.js exports no sampler, and accepts one that does', () => {
    const m = { ...valid, source: 'manual', sources: { p: { api: 'c', path: '/p', items: 'i', id: 'id' } } };
    expect(checkScenarioFiles('orders', m, read({ 'requests.js': requests }))).toEqual([expect.stringMatching(/^orders\/requests\.js: manifest\.yaml declares sources.*export const sampler/)]);
    expect(checkScenarioFiles('orders', m, read({ 'requests.js': `${requests}export const sampler = {};\n` }))).toEqual([]);
  });

  describe('flows', () => {
    const m = { ...valid, source: 'har', specHash: undefined, flowSteps: 3 };
    const flow = '// restless:begin flow\nexport function iterate() {}\n// restless:end flow\n';

    it('accepts a flow section with flowSteps', () => {
      expect(checkScenarioFiles('orders', m, read({ 'requests.js': flow }))).toEqual([]);
    });

    it('rejects flowSteps without a flow section, and a flow section without flowSteps', () => {
      expect(checkScenarioFiles('orders', m, read({ 'requests.js': requests }))).toEqual([
        expect.stringMatching(/^orders\/requests\.js: manifest\.yaml sets flowSteps but requests\.js has no flow section/),
      ]);
      expect(checkScenarioFiles('orders', { ...m, flowSteps: undefined }, read({ 'requests.js': flow }))).toEqual([
        expect.stringMatching(/^orders\/requests\.js: line 1: a flow section needs flowSteps in manifest\.yaml/),
      ]);
    });

    it('rejects flowSteps in a scenario with a sampler', () => {
      expect(checkScenarioFiles('orders', m, read({ 'requests.js': `${flow}export const sampler = {};\n` }))).toEqual([
        expect.stringMatching(/^orders\/requests\.js: flowSteps cannot be used with `export const sampler`/),
      ]);
    });

    it('accepts flowSteps only as a whole number of at least 2', () => {
      const ok = { ...valid, flowSteps: 2 };
      expect(checkManifest('orders', ok, files)).toEqual([]);
      for (const flowSteps of [1, 2.5, '3']) expect(checkManifest('orders', { ...valid, flowSteps }, files)).not.toEqual([]);
    });
  });

  describe('source params', () => {
    const sampler = `${requests}export const sampler = {};\n`;
    const m = (params, fields = { footprint: 'fp' }) => ({
      ...valid,
      source: 'manual',
      sources: { products: { api: 'c', path: '/p', items: 'i', id: 'id', fields } },
      params,
    });
    const check = (manifest) => checkScenarioFiles('orders', manifest, read({ 'requests.js': sampler }));

    it('accepts params whose source and fields are declared', () => {
      expect(check(m({ product: { type: 'source', source: 'products' }, point: { type: 'geo', within: 'product.footprint' } }))).toEqual([]);
    });

    it('rejects a source param whose source is not in sources', () => {
      expect(check(m({ product: { type: 'source', source: 'zones' } }))).toEqual(['orders/manifest.yaml: param "product" reads source "zones", which sources does not declare']);
    });

    it.each(['within', 'from'])('rejects %s naming a field the source does not declare', (key) => {
      const problems = check(m({ product: { type: 'source', source: 'products' }, point: { type: 'geo', [key]: 'product.weight' } }));

      expect(problems).toEqual([`orders/manifest.yaml: param "point" ${key} "product.weight": source "products" declares no field "weight"`]);
    });
  });

  it('accepts a snapshot whose hash is the manifest specHash', () => {
    const m = { ...valid, specHash: specHash(snapshot) };
    expect(checkScenarioFiles('orders', m, read({ 'requests.js': requests, 'spec.snapshot.json': JSON.stringify(snapshot) }))).toEqual([]);
  });

  it('reports a specHash that is not the snapshot hash, and a snapshot that is not JSON', () => {
    const files = { 'requests.js': requests, 'spec.snapshot.json': JSON.stringify(snapshot) };
    expect(checkScenarioFiles('orders', valid, read(files))).toEqual([`orders/manifest.yaml: specHash abc123 is not the hash of spec.snapshot.json (${specHash(snapshot)})`]);
    expect(checkScenarioFiles('orders', valid, read({ ...files, 'spec.snapshot.json': '{' }))[0]).toMatch(/^orders\/spec\.snapshot\.json: not JSON: /);
  });

  const manual = { ...valid, source: 'manual', endpoints: [{ method: 'GET', path: '/orders' }], writeEnabled: [] };
  const withImport = (line) => `${line}\n${requests}`;
  const usesCtxCheck = /^orders\/requests\.js: line 1: .*ctx\.check/;

  it('rejects a scenario that imports k6 check', () => {
    expect(checkScenarioFiles('orders', manual, read({ 'requests.js': withImport("import { check } from 'k6';") }))).toEqual([expect.stringMatching(usesCtxCheck)]);
    expect(checkScenarioFiles('orders', manual, read({ 'requests.js': withImport("import { sleep, check } from 'k6';") }))).toEqual([expect.stringMatching(usesCtxCheck)]);
  });

  it('rejects an aliased import of k6 check', () => {
    expect(checkScenarioFiles('orders', manual, read({ 'requests.js': withImport("import { check as c } from 'k6'") }))).toEqual([expect.stringMatching(usesCtxCheck)]);
  });

  it.each([
    ["import * as k6 from 'k6';"],
    ["import k6 from 'k6';"],
    ["import k6, { sleep } from 'k6';"],
    ["const k6 = require('k6');"],
    ["const k6 = await import('k6');"],
  ])('rejects reaching k6 as a whole: %s', (line) => {
    expect(checkScenarioFiles('orders', manual, read({ 'requests.js': withImport(line) }))).toEqual([expect.stringMatching(usesCtxCheck)]);
  });

  it('checks every file given, naming the file', () => {
    const files = { 'requests.js': requests, 'helpers.js': "import { check } from 'k6';\n" };

    expect(checkScenarioFiles('orders', manual, read(files), ['requests.js', 'helpers.js'])).toEqual([expect.stringMatching(/^orders\/helpers\.js: line 1: .*ctx\.check/)]);
  });

  it('ignores an import inside a comment, and a URL that looks like one', () => {
    const src = withImport("// import { check } from 'k6';\n/* import k6 from 'k6';\n*/ const url = 'http://x'; // import * as k6 from 'k6'");

    expect(checkScenarioFiles('orders', manual, read({ 'requests.js': src }))).toEqual([]);
  });

  it('keeps the line number of an import that follows a comment', () => {
    const src = "/* a\nb */\nimport { check } from 'k6';\n" + requests;

    expect(checkScenarioFiles('orders', manual, read({ 'requests.js': src }))).toEqual([expect.stringMatching(/requests\.js: line 3: /)]);
  });

  it('accepts other k6 imports and ctx.check', () => {
    const src = withImport("import { sleep, checker } from \"k6\";\nconst r = ctx.check(1, {});");
    expect(checkScenarioFiles('orders', manual, read({ 'requests.js': src }))).toEqual([]);
  });

  it.each([
    ['const u = new URL(path, base);', 'URL'],
    ['const q = new URLSearchParams(query);', 'URLSearchParams'],
    ['const copy = structuredClone(x);', 'structuredClone'],
    ['const r = fetch(url);', 'fetch'],
    ['const s = atob(text);', 'atob'],
    ['const s = btoa(text);', 'btoa'],
    ["const b = Buffer.from('x');", 'Buffer'],
    ['const t = process.env.TOKEN;', 'process'],
  ])('rejects a global k6 lacks: %s', (line, global) => {
    expect(checkScenarioFiles('orders', manual, read({ 'requests.js': withImport(line) }))).toEqual([
      `orders/requests.js: line 1: k6 has no global ${global}; scenarios run in k6, not Node or a browser`,
    ]);
  });

  it('reports each use of a missing global on its own line', () => {
    const src = withImport('const a = new URL(x);\nconst b = atob(y);');

    expect(checkScenarioFiles('orders', manual, read({ 'requests.js': src }))).toEqual([
      expect.stringMatching(/^orders\/requests\.js: line 1: k6 has no global URL;/),
      expect.stringMatching(/^orders\/requests\.js: line 2: k6 has no global atob;/),
    ]);
  });

  it('accepts those names as members, parts of other names, or in comments and strings', () => {
    const src = withImport(
      "const r = ctx.fetch(u);\nconst url = res.url;\nconst myURL = toURL(x);\n// new URL(x)\nconst s = 'fetch(x) and process.env';\nconst baseURL = 'http://x';",
    );

    expect(checkScenarioFiles('orders', manual, read({ 'requests.js': src }))).toEqual([]);
  });

  it('accepts every scenario in the repo', () => {
    const { entries } = loadScenarios();
    const found = entries.flatMap(({ name, manifest }) => checkScenarioFiles(name, manifest, (file) => readFileSync(join(SCENARIOS_ROOT, name, file), 'utf8'), scenarioJsFiles(join(SCENARIOS_ROOT, name))));

    expect(found).toEqual([]);
  });

  it('checks the generated sections, and skips the snapshot for other sources', () => {
    const m = { ...valid, source: 'manual', endpoints: [{ method: 'GET', path: '/other' }], writeEnabled: [] };
    expect(checkScenarioFiles('orders', m, read({ 'requests.js': requests }))).toEqual(['orders/requests.js: line 1: section GET /orders is not in manifest.yaml endpoints']);
  });
});

describe('scenarioJsFiles', () => {
  it('lists the .js files of a directory and its subdirectories', () => {
    const dir = mkdtempSync(join(tmpdir(), 'restless-scenario-'));
    try {
      mkdirSync(join(dir, 'lib'));
      writeFileSync(join(dir, 'requests.js'), '');
      writeFileSync(join(dir, 'manifest.yaml'), '');
      writeFileSync(join(dir, 'lib', 'x.js'), '');

      expect(scenarioJsFiles(dir).sort()).toEqual(['lib/x.js', 'requests.js']);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe('stubRegistry', () => {
  const entries = [
    { name: 'plain', manifest: { name: 'plain', endpoints: [], goals: {} } },
    { name: 'sampled', manifest: { name: 'sampled', endpoints: [], goals: {} } },
  ];
  const sources = { plain: 'export function iterate() {}', sampled: 'export const sampler = {};' };
  const registry = stubRegistry(entries, (name) => sources[name]);
  const item = (scenario, extra = {}) => ({ scenario, profile: 'smoke', rate: 1, durationSec: 1, ...extra });
  const run = (...items) => ({ runId: 'v', items, targets: { plain: 'http://p', sampled: 'http://s' }, safety: { errorRate: 0.5, p99Ms: 1000 } });

  it('should accept a mix on a scenario that exports a sampler', () => {
    expect(() => validateRun(run(item('sampled', { mix: { valid: 50 } })), registry)).not.toThrow();
  });

  it('should refuse a mix on a scenario without one, and a bad mix on one with one', () => {
    expect(() => validateRun(run(item('plain', { mix: { valid: 50 } })), registry)).toThrow('has no sampler');
    expect(() => validateRun(run(item('sampled', { mix: { valid: 80, explore: 30 } })), registry)).toThrow('over 100');
  });

  it('should not detect a sampler exported any other way than export const', () => {
    const other = stubRegistry(entries, () => 'const sampler = {};\nexport { sampler };');

    expect(other.sampled.module).not.toHaveProperty('sampler');
  });
});
