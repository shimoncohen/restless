import { readFileSync, readdirSync } from 'node:fs';
import { sep } from 'node:path';
import Ajv from 'ajv';
import { parse } from 'yaml';
import { checkSections } from './sections.mjs';
import { specHash } from './spec.mjs';

const readJson = (rel) => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'));

const ajv = new Ajv({ allErrors: true });
ajv.addSchema(readJson('../../scenarios/_schema/manifest.schema.json'));
const validateManifest = ajv.getSchema('manifest.schema.json');
const validateSuite = ajv.compile(readJson('../../scenarios/_schema/suite.schema.json'));

const READ_METHODS = new Set(['GET', 'HEAD']);

const schemaProblems = (file, errors) => errors.map((e) => `${file}: ${e.instancePath || '/'} ${e.message}`);

export function scenarioNames(root) {
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
    .map((d) => d.name)
    .sort();
}

export const readYaml = (path) => parse(readFileSync(path, 'utf8'));

export function checkManifest(name, manifest, files) {
  const file = `${name}/manifest.yaml`;
  if (!validateManifest(manifest)) return schemaProblems(file, validateManifest.errors);

  const problems = [];
  if (manifest.name !== name) problems.push(`${file}: name "${manifest.name}" must match the folder name`);
  const endpoints = new Set(manifest.endpoints.map((e) => `${e.method} ${e.path}`));
  for (const w of manifest.writeEnabled ?? []) {
    if (!endpoints.has(w)) problems.push(`${file}: writeEnabled "${w}" is not in endpoints`);
    else if (READ_METHODS.has(w.split(' ')[0])) problems.push(`${file}: writeEnabled "${w}" is a read, not a write`);
  }
  const targetNames = new Set([manifest.service, ...Object.values(manifest.sources ?? {}).map((s) => s.api)]);
  for (const key of Object.keys(manifest.targets ?? {})) {
    if (!targetNames.has(key)) problems.push(`${file}: targets "${key}" is neither the service nor the api of a source`);
  }
  const p95 = manifest.goals?.p95Ms;
  if (p95 !== undefined && manifest.expectedLatencyMs !== undefined && p95 < manifest.expectedLatencyMs) {
    problems.push(
      `${file}: goals.p95Ms ${p95} is below expectedLatencyMs ${manifest.expectedLatencyMs}, the measured p95, ` +
        'so every run fails it; raise the goal or measure again',
    );
  }
  if (!files.has('requests.js')) problems.push(`${name}: requests.js is missing`);
  if (manifest.source === 'openapi' && !files.has('spec.snapshot.json')) {
    problems.push(`${name}: spec.snapshot.json is missing (source is openapi)`);
  }
  return problems;
}

export function checkSuite(fileName, suite, scenarios, profileNames) {
  const file = `_suites/${fileName}`;
  if (!validateSuite(suite)) return schemaProblems(file, validateSuite.errors);

  const problems = [];
  suite.items.forEach((item, i) => {
    if (!scenarios.has(item.scenario)) problems.push(`${file}: items[${i}] unknown scenario "${item.scenario}"`);
    if (!profileNames.has(item.profile)) problems.push(`${file}: items[${i}] unknown profile "${item.profile}"`);
  });
  return problems;
}

const K6_NAMED_CHECK = /import\s*\{[^}]*\bcheck\b[^}]*\}\s*from\s*['"]k6['"]/;
// A namespace, a default import or a call to require or import() reaches check without naming it.
const K6_WHOLE = /import\s+[^{\s][^;'"]*from\s*['"]k6['"]|(?:require|import)\s*\(\s*['"]k6['"]\s*\)/;
const WHY = "use ctx.check, because k6's own check feeds no per-item live check rate";

// Blanks comments but keeps strings and line breaks, so line numbers stay right and a URL's // is not a comment.
const STRINGS_AND_COMMENTS = /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;
const withoutComments = (source) => source.replace(STRINGS_AND_COMMENTS, (all, str) => str ?? all.replace(/[^\n]/g, ' '));

export function scenarioJsFiles(dir) {
  return readdirSync(dir, { recursive: true }).filter((f) => f.endsWith('.js')).map((f) => f.split(sep).join('/'));
}

function checkNoK6Check(name, file, rawSource) {
  const source = withoutComments(rawSource);
  const named = K6_NAMED_CHECK.exec(source);
  const whole = named ? null : K6_WHOLE.exec(source);
  const match = named ?? whole;
  if (!match) return [];
  const line = source.slice(0, match.index).split('\n').length;
  const what = named ? "import of check from 'k6'" : "import of all of 'k6'; import only named members other than check";
  return [`${name}/${file}: line ${line}: ${what}; ${WHY}`];
}

// Globals the k6 runtime lacks (checked against the Dockerfile's k6 image); code using one fails only once k6 runs it.
const K6_MISSING_GLOBALS = /(?<![\w$.])(URL|URLSearchParams|structuredClone|fetch|atob|btoa|Buffer|process)\b(?=\s*[.(])/g;
const QUOTED = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g;

function checkK6Globals(name, file, rawSource) {
  const source = withoutComments(rawSource).replace(QUOTED, (s) => s.replace(/[^\n]/g, ' '));
  return [...source.matchAll(K6_MISSING_GLOBALS)].map((m) => {
    const line = source.slice(0, m.index).split('\n').length;
    return `${name}/${file}: line ${line}: k6 has no global ${m[1]}; scenarios run in k6, not Node or a browser`;
  });
}

function checkSourceParams(name, manifest) {
  const file = `${name}/manifest.yaml`;
  const params = manifest.params ?? {};
  const sources = manifest.sources ?? {};
  const problems = [];
  for (const [param, p] of Object.entries(params)) {
    if (p.type === 'source' && !Object.hasOwn(sources, p.source)) problems.push(`${file}: param "${param}" reads source "${p.source}", which sources does not declare`);
    for (const key of ['within', 'from']) {
      if (p[key] === undefined) continue;
      const [ref, field] = p[key].split('.');
      const source = params[ref]?.type === 'source' ? sources[params[ref].source] : undefined;
      if (source && !Object.hasOwn(source.fields ?? {}, field)) problems.push(`${file}: param "${param}" ${key} "${p[key]}": source "${params[ref].source}" declares no field "${field}"`);
    }
  }
  return problems;
}

export function checkScenarioFiles(name, manifest, readFile, files = ['requests.js']) {
  const problems = [
    ...checkSections(name, readFile('requests.js'), manifest),
    ...files.flatMap((file) => [...checkNoK6Check(name, file, readFile(file)), ...checkK6Globals(name, file, readFile(file))]),
  ];
  if (manifest.flowSteps && SAMPLER_EXPORT.test(readFile('requests.js'))) {
    problems.push(`${name}/requests.js: flowSteps cannot be used with \`export const sampler\`, which sends one request per iteration`);
  }
  if (manifest.sources && !SAMPLER_EXPORT.test(readFile('requests.js'))) {
    problems.push(`${name}/requests.js: manifest.yaml declares sources, which only a scenario with \`export const sampler\` can use`);
  }
  problems.push(...checkSourceParams(name, manifest));
  if (manifest.source !== 'openapi') return problems;
  let snapshot;
  try {
    snapshot = JSON.parse(readFile('spec.snapshot.json'));
  } catch (err) {
    return [...problems, `${name}/spec.snapshot.json: not JSON: ${err.message}`];
  }
  const hash = specHash(snapshot);
  if (hash !== manifest.specHash) problems.push(`${name}/manifest.yaml: specHash ${manifest.specHash} is not the hash of spec.snapshot.json (${hash})`);
  return problems;
}

const noop = () => undefined;
const SAMPLER_STUB = { explore: noop, near: noop, miss: noop, classify: noop, send: noop };
// shortcut: only `export const sampler` is detected, as in the backend's scenarioSource.ts; keep the two in step.
export const SAMPLER_EXPORT = /^export\s+const\s+sampler\b/m;

/** Node cannot import requests.js (it imports k6), so each module is a stub that has a sampler when requests.js exports one. */
export function stubRegistry(entries, readRequests) {
  return Object.fromEntries(
    entries.map(({ name, manifest }) => {
      const module = { iterate: noop, teardown: noop, ...(SAMPLER_EXPORT.test(readRequests(name)) ? { sampler: SAMPLER_STUB } : {}) };
      return [name, { module, manifest }];
    }),
  );
}
