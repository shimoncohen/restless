import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import { loadRepos } from '@src/scenarios/repos';

const tempDirs: string[] = [];

function fixture(version: string | null, markers: Record<string, string>, lists: Record<string, string> = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'restless-repos-'));
  tempDirs.push(dir);
  if (version !== null) writeFileSync(path.join(dir, 'version.txt'), `${version}\n`);
  if (Object.keys(markers).length > 0) mkdirSync(path.join(dir, '_repos'));
  for (const [file, body] of Object.entries(markers)) writeFileSync(path.join(dir, '_repos', file), body);
  for (const [file, body] of Object.entries(lists)) writeFileSync(path.join(dir, '_repos', file), body);
  return dir;
}

const marker = (name: string, runner = '0.1.0'): string => `name: ${name}\ngitUrl: https://git.test/${name}.git\nrunner: ${runner}\n`;

describe('loadRepos', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('should return no repos, without reading version.txt, when there is no _repos folder', () => {
    expect(loadRepos(fixture(null, {}))).toEqual([]);
  });

  it('should return a repo with its sorted scenarios', () => {
    const dir = fixture('0.1.0', { 'a.yaml': marker('a') }, { 'a.scenarios': 'zeta\n\nalpha\n' });

    expect(loadRepos(dir)).toEqual([{ name: 'a', gitUrl: 'https://git.test/a.git', runner: '0.1.0', scenarios: ['alpha', 'zeta'] }]);
  });

  it('should return the repos sorted by name', () => {
    const dir = fixture('0.1.0', { 'b.yaml': marker('b'), 'a.yaml': marker('a') }, { 'a.scenarios': 'x\n', 'b.scenarios': 'y\n' });

    expect(loadRepos(dir).map((r) => r.name)).toEqual(['a', 'b']);
  });

  it('should reject a marker without its scenario list', () => {
    const dir = fixture('0.1.0', { 'a.yaml': marker('a') });

    expect(() => loadRepos(dir)).toThrow('_repos/a.yaml: no scenario list _repos/a.scenarios');
  });

  it('should reject a git URL with credentials without echoing it', () => {
    const dir = fixture('0.1.0', { 'a.yaml': 'name: a\ngitUrl: https://user:s3cret@git.test/a.git\nrunner: 0.1.0\n' }, { 'a.scenarios': 'x\n' });

    expect(() => loadRepos(dir)).toThrow('_repos/a.yaml: gitUrl has credentials');
    expect(() => loadRepos(dir)).not.toThrow(/s3cret/);
  });

  it('should reject a marker without gitUrl', () => {
    const dir = fixture('0.1.0', { 'a.yaml': 'name: a\nrunner: 0.1.0\n' });

    expect(() => loadRepos(dir)).toThrow(/_repos\/a\.yaml: .*gitUrl/);
  });

  it('should reject a name that differs from the file name', () => {
    const dir = fixture('0.1.0', { 'a.yaml': marker('b') });

    expect(() => loadRepos(dir)).toThrow('_repos/a.yaml: name "b" must match the file name');
  });

  it('should reject a runner of another minor', () => {
    const dir = fixture('0.1.0', { 'a.yaml': marker('a', '0.2.0') });

    expect(() => loadRepos(dir)).toThrow('_repos/a.yaml: built for runner 0.2.0, this deployment runs 0.1.0');
  });

  it('should accept a runner that differs only in patch', () => {
    const dir = fixture('0.1.0', { 'a.yaml': marker('a', '0.1.7') }, { 'a.scenarios': 'x\n' });

    expect(loadRepos(dir)).toHaveLength(1);
  });

  it('should reject a runner of another major', () => {
    const dir = fixture('0.1.0', { 'a.yaml': marker('a', '1.1.0') });

    expect(() => loadRepos(dir)).toThrow('built for runner 1.1.0, this deployment runs 0.1.0');
  });

  it('should reject markers without a version.txt', () => {
    const dir = fixture(null, { 'a.yaml': marker('a') });

    expect(() => loadRepos(dir)).toThrow('version.txt is missing');
  });

  it('should name every bad repo in one error', () => {
    const dir = fixture('0.1.0', { 'a.yaml': marker('a', '0.2.0'), 'b.yaml': marker('b', '0.3.0') });

    expect(() => loadRepos(dir)).toThrow(
      '_repos/a.yaml: built for runner 0.2.0, this deployment runs 0.1.0; _repos/b.yaml: built for runner 0.3.0, this deployment runs 0.1.0'
    );
  });

  it('should reject a marker that is not valid YAML', () => {
    const dir = fixture('0.1.0', { 'a.yaml': 'name: [a\n' });

    expect(() => loadRepos(dir)).toThrow(/_repos\/a\.yaml: parse error/);
  });

  it('should reject a scenario list without a marker', () => {
    const dir = fixture('0.1.0', { 'a.yaml': marker('a') }, { 'x.scenarios': 'httpbin\n' });

    expect(() => loadRepos(dir)).toThrow('_repos/x.scenarios: no marker _repos/x.yaml; the scenario image did not finish loading');
  });

  it('should report an orphan list together with a bad marker', () => {
    const dir = fixture('0.1.0', { 'a.yaml': marker('a', '0.2.0') }, { 'x.scenarios': 'httpbin\n' });

    expect(() => loadRepos(dir)).toThrow('_repos/a.yaml: built for runner 0.2.0, this deployment runs 0.1.0; _repos/x.scenarios: no marker');
  });

  it.each(['', 'garbage', '1.2'])('should reject version.txt content "%s"', (version) => {
    const dir = fixture(version, { 'a.yaml': marker('a') });

    expect(() => loadRepos(dir)).toThrow(`version.txt: "${version}" is not a version like 0.1.0`);
  });

  it('should ignore files that are not markers and name a marker that is not a file', () => {
    const dir = fixture('0.1.0', { 'a.yaml': marker('a'), 'README.md': 'hi' }, { 'a.scenarios': 'x\n' });
    mkdirSync(path.join(dir, '_repos', 'x.yaml'));
    writeFileSync(path.join(dir, '_repos', '.yaml'), marker('a'));

    expect(() => loadRepos(dir)).toThrow('_repos/.yaml: has no name; _repos/x.yaml: is not a file');
  });
});
