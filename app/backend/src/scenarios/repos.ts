import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import { parse } from 'yaml';

interface ScenarioRepo {
  name: string;
  gitUrl: string;
  runner: string;
  scenarios: string[];
}

const SEMVER = '^\\d+\\.\\d+\\.\\d+$';
const validateMarker = new Ajv({ allErrors: true }).compile<Omit<ScenarioRepo, 'scenarios'>>({
  type: 'object',
  required: ['name', 'gitUrl', 'runner'],
  properties: {
    name: { type: 'string', pattern: '^[a-z0-9-]+$' },
    gitUrl: { type: 'string', minLength: 1 },
    runner: { type: 'string', pattern: SEMVER },
  },
});

const majorMinor = (version: string): string => version.replace(/^(\d+\.\d+).*$/, '$1');

// Only http(s) is checked: the user of an ssh URL (git@host) is not a secret.
function hasCredentials(gitUrl: string): boolean {
  try {
    const url = new URL(gitUrl);
    return /^https?:$/.test(url.protocol) && (url.username !== '' || url.password !== '');
  } catch {
    return false;
  }
}

function readMarker(dir: string, name: string, version: string): ScenarioRepo {
  let marker: unknown;
  try {
    marker = parse(readFileSync(join(dir, '_repos', `${name}.yaml`), 'utf8'));
  } catch (error) {
    throw new Error(`parse error: ${(error as Error).message.split('\n')[0] ?? ''}`);
  }
  if (!validateMarker(marker)) {
    throw new Error((validateMarker.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message ?? ''}`).join(', '));
  }
  if (marker.name !== name) throw new Error(`name "${marker.name}" must match the file name`);
  if (hasCredentials(marker.gitUrl)) throw new Error('gitUrl has credentials');
  if (majorMinor(marker.runner) !== majorMinor(version)) {
    throw new Error(`built for runner ${marker.runner}, this deployment runs ${version}`);
  }
  const listFile = join(dir, '_repos', `${name}.scenarios`);
  if (!existsSync(listFile)) throw new Error(`no scenario list _repos/${name}.scenarios`);
  const scenarios = readFileSync(listFile, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
  return { ...marker, scenarios: scenarios.sort() };
}

function readVersion(dir: string): string {
  const versionFile = join(dir, 'version.txt');
  if (!existsSync(versionFile)) throw new Error('version.txt is missing, so the runner version of _repos cannot be checked');
  const version = readFileSync(versionFile, 'utf8').trim();
  if (!new RegExp(SEMVER).test(version)) throw new Error(`version.txt: "${version}" is not a version like 0.1.0`);
  return version;
}

const stripExt = (file: string, ext: string): string => file.slice(0, -ext.length);

function loadRepos(dir: string): ScenarioRepo[] {
  const reposDir = join(dir, '_repos');
  if (!existsSync(reposDir)) return [];
  const entries = readdirSync(reposDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const markers = entries.filter((e) => e.name.endsWith('.yaml'));
  const markerNames = new Set(markers.map((e) => stripExt(e.name, '.yaml')));
  const orphans = entries.filter((e) => e.name.endsWith('.scenarios') && !markerNames.has(stripExt(e.name, '.scenarios')));
  if (markers.length === 0 && orphans.length === 0) return [];
  const version = markers.length > 0 ? readVersion(dir) : '';

  const repos: ScenarioRepo[] = [];
  const problems: string[] = [];
  for (const entry of markers) {
    const name = stripExt(entry.name, '.yaml');
    try {
      if (name === '') throw new Error('has no name');
      if (!entry.isFile()) throw new Error('is not a file');
      repos.push(readMarker(dir, name, version));
    } catch (error) {
      problems.push(`_repos/${entry.name}: ${(error as Error).message}`);
    }
  }
  for (const entry of orphans) {
    problems.push(`_repos/${entry.name}: no marker _repos/${stripExt(entry.name, '.scenarios')}.yaml; the scenario image did not finish loading`);
  }
  if (problems.length > 0) throw new Error(problems.join('; '));
  return repos;
}

export { loadRepos };
export type { ScenarioRepo };
