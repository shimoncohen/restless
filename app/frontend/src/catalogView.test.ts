import { describe, expect, it } from 'vitest';
import { ApiError } from './api';
import {
  addApiProblem,
  checkAddApi,
  scanError,
  buildApiRequest,
  emptyAddApiForm,
  instancesLabel,
  scanProblems,
  scanSummary,
  repoLinkTarget,
  repoOfScenario,
  shortHash,
  skillCommand,
  specHref,
  validateAddApi,
  type AddApiForm,
} from './catalogView';

const form = (patch: Partial<AddApiForm>): AddApiForm => ({ ...emptyAddApiForm(), name: ' geoserver ', baseUrl: ' http://geoserver.test ', ...patch });

describe('catalogView', () => {
  it('should give the skill command for an API that needs one', () => {
    expect(skillCommand({ name: 'orders-api', status: 'missing' })).toBe('/generate-scenarios orders-api');
    expect(skillCommand({ name: 'orders-api', status: 'outdated' })).toBe('/update-stale-scenarios orders-api');
    expect(skillCommand({ name: 'orders-api', status: 'ok' })).toBeUndefined();
  });

  const entry = (result: 'new' | 'changed' | 'unchanged' | 'noSpec' | 'skipped' | 'error', reason: string | null = null) => ({ api: 'x', instance: 'ns/x', result, reason });

  const scanned = (apis: ReturnType<typeof entry>[], servicesWithoutSpec = 0) => ({ apis, errors: [], servicesWithoutSpec });

  it('should count the scan results in words', () => {
    expect(scanSummary(scanned([entry('new'), entry('noSpec'), entry('noSpec'), entry('unchanged')]))).toBe('Scan done: 1 new, 1 unchanged, 2 whose spec failed to load.');
    expect(scanSummary(scanned([entry('changed')]))).toBe('Scan done: 1 changed.');
    expect(scanSummary(scanned([]))).toBe('The scan found no APIs.');
    expect(scanSummary(scanned([entry('new'), entry('error', 'cannot store the instance')]))).toBe('Scan done: 1 new, 1 failed.');
  });

  it('should count the Services skipped for having no spec', () => {
    expect(scanSummary(scanned([entry('new')], 12))).toBe('Scan done: 1 new, 12 Services without a spec skipped.');
    expect(scanSummary(scanned([], 1))).toBe('Scan done: 1 Service without a spec skipped.');
  });

  it('should list the instances that failed or were skipped, with their reason', () => {
    const result = scanned([entry('new'), entry('error', 'cannot store the instance'), { ...entry('noSpec'), api: 'y', instance: 'ns/y', reason: 'the spec is nested too deeply' }, entry('skipped')]);

    expect(scanProblems(result)).toEqual(['x ns/x: cannot store the instance', 'y ns/y: the spec is nested too deeply', 'x ns/x: skipped']);
    expect(scanProblems(scanned([entry('error')]))).toEqual(['x ns/x: failed']);
  });

  it('should explain a refused Add API in words', () => {
    expect(addApiProblem(new ApiError(413, 'payload too large'))).toMatchObject({ field: 'specText', message: expect.stringMatching(/too large/) });
    expect(addApiProblem(new ApiError(409, 'taken'))).toEqual({ field: 'name', message: 'taken' });
    expect(addApiProblem(new Error('boom'))).toEqual({ message: 'boom' });
  });

  it('should send only the chosen spec source, trimmed', () => {
    expect(buildApiRequest(form({ source: 'url', specUrl: ' http://geoserver.test/api.json ', specText: 'ignored' }))).toEqual({
      name: 'geoserver',
      baseUrl: 'http://geoserver.test',
      specUrl: 'http://geoserver.test/api.json',
    });
    expect(buildApiRequest(form({ source: 'file', specUrl: 'ignored', specText: 'openapi: 3.0.1' }))).toEqual({
      name: 'geoserver',
      baseUrl: 'http://geoserver.test',
      specText: 'openapi: 3.0.1',
    });
    expect(buildApiRequest(form({ source: 'none', specUrl: 'ignored' }))).toEqual({ name: 'geoserver', baseUrl: 'http://geoserver.test' });
  });

  it.each([
    ['a name with capitals', { name: 'GeoServer' }, /name/],
    ['a base URL without a scheme', { baseUrl: 'geoserver.test' }, /base URL/],
    ['a spec URL without a scheme', { source: 'url' as const, specUrl: 'geoserver.test/api.json' }, /spec URL/],
    ['no file chosen', { source: 'file' as const }, /spec file/],
  ])('should refuse %s', (_name, patch, message) => {
    expect(validateAddApi(form(patch))).toMatch(message);
  });

  it('should refuse values over the API limits, naming the field', () => {
    expect(checkAddApi(form({ name: 'a'.repeat(64) }))).toMatchObject({ field: 'name', message: expect.stringMatching(/63/) });
    expect(checkAddApi(form({ baseUrl: `http://${'a'.repeat(2048)}` }))).toMatchObject({ field: 'baseUrl', message: expect.stringMatching(/2048/) });
    expect(checkAddApi(form({ source: 'url', specUrl: `http://${'a'.repeat(2048)}` }))).toMatchObject({ field: 'specUrl' });
    expect(checkAddApi(form({ name: 'a'.repeat(63), source: 'none' }))).toBeUndefined();
  });

  it('should lead a scan error with a short line and keep the raw text', () => {
    const raw = 'cannot list the Services of namespace restless-runs: HTTP 403: services is forbidden: User "x" cannot list resource "services"';
    expect(scanError(raw)).toEqual({ short: 'Cannot list Services in restless-runs: no permission (HTTP 403)', raw });
    expect(scanError(raw.replace('403', '500'))).toMatchObject({ short: 'Cannot list Services in restless-runs (HTTP 500)' });
    expect(scanError('something else')).toEqual({ short: 'something else' });
  });

  it('should accept a base URL alone', () => {
    expect(validateAddApi(form({ source: 'none' }))).toBeUndefined();
  });

  it('should link to the spec of one instance', () => {
    expect(specHref('dev', 'orders-api', 'team-a/orders-api')).toBe('/environments/dev/apis/orders-api/spec?instance=team-a%2Forders-api');
  });

  it('should count current instances, spec versions only when they differ, and gone instances apart', () => {
    expect(instancesLabel({ instanceCount: 1, versionCount: 1, goneCount: 0 })).toBe('1 instance');
    expect(instancesLabel({ instanceCount: 3, versionCount: 1, goneCount: 0 })).toBe('3 instances');
    expect(instancesLabel({ instanceCount: 3, versionCount: 2, goneCount: 0 })).toBe('3 instances, 2 spec versions');
    expect(instancesLabel({ instanceCount: 1, versionCount: 1, goneCount: 2 })).toBe('1 instance, 2 gone');
    expect(instancesLabel({ instanceCount: 0, versionCount: 0, goneCount: 1 })).toBe('0 instances, 1 gone');
  });

  it('should shorten a hash for display', () => {
    expect(shortHash(`sha256:${'a'.repeat(64)}`)).toBe('aaaaaaaaaaaa');
    expect(shortHash(null)).toBe('–');
  });
});

describe('repo links', () => {
  const demo = { name: 'demo', gitUrl: 'https://example.com/demo.git', runner: '0.1.0', scenarios: ['httpbin'] };
  const repos = [demo];

  it('shows nothing for a scenario without a repo', () => {
    expect(repoLinkTarget(null, repos)).toBeNull();
  });

  it('links a known repo to its git URL', () => {
    expect(repoLinkTarget('demo', repos)).toEqual({ name: 'demo', href: 'https://example.com/demo.git' });
  });

  it('keeps the name without a link for an unknown repo', () => {
    expect(repoLinkTarget('other', repos)).toEqual({ name: 'other' });
    expect(repoLinkTarget('demo', undefined)).toEqual({ name: 'demo' });
  });

  it('keeps an ssh git URL as plain text', () => {
    expect(repoLinkTarget('demo', [{ ...demo, gitUrl: 'git@example.com:demo.git' }])).toEqual({ name: 'demo' });
  });

  it('finds the repo that holds a scenario', () => {
    expect(repoOfScenario('httpbin', repos)).toBe('demo');
    expect(repoOfScenario('other', repos)).toBeNull();
    expect(repoOfScenario('httpbin', undefined)).toBeNull();
  });
});
