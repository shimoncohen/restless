import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { parse, stringify } from 'yaml';
import { loadAppConfig } from '@common/appConfig';

const fixture = path.resolve('tests/fixtures/app.test.yaml');
const { env } = process;

function writeVariant(change: (config: Record<string, unknown>) => void): string {
  const config = parse(readFileSync(fixture, 'utf8')) as Record<string, unknown>;
  change(config);
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'restless-config-')), 'app.yaml');
  writeFileSync(file, stringify(config));
  return file;
}

const withPassword = (password: string): NodeJS.ProcessEnv => ({ ...env, ['RESTLESS_DB_PASSWORD']: password });

describe('loadAppConfig', () => {
  it('should load the test fixture, take the password from the environment and resolve scenariosDir from the file', () => {
    const config = loadAppConfig(fixture, env);

    expect(config.db).toMatchObject({ host: 'localhost', schema: 'restless', password: 'postgres' });
    expect(config.scenariosDir).toBe(path.resolve('../../scenarios'));
    expect(config.environments.map((e) => e.name)).toEqual(['dev', 'prod']);
  });

  it('should load the example config', () => {
    const config = loadAppConfig(path.resolve('config/app.example.yaml'), env);

    expect(config.environments[0]).toMatchObject({
      name: 'local',
      isProd: false,
      allowedHosts: ['httpbin.restless-runs.svc.cluster.local'],
      maxRate: 500,
    });
    expect(config.kubernetes).toMatchObject({
      namespace: 'restless-runs',
      resources: { limits: { cpu: '1', memory: '512Mi' } },
      capacityPerPod: 200,
      vusPerPod: 100,
      memoryPerVuMi: 3.6,
      podBaseMemoryMi: 128,
      pollIntervalSec: 5,
      sweepIntervalSec: 300,
      startGraceSec: 120,
    });
    expect(config.limits).toEqual({ maxConcurrentRuns: 3, maxPodsPerRun: 10 });
    expect(config.discovery).toEqual({ scanIntervalSec: 3600, fetchTimeoutSec: 5, maxSpecMb: 5 });
    expect(config.environments[0]?.scanNamespaces).toEqual([]);
    expect(config.environments[0]?.prometheusUrl).toBe('http://prometheus.monitoring.svc.cluster.local:9090');
    expect(config.results.serviceMetricsDelaySec).toBe(90);
  });

  it('should leave the scan namespaces unset when an environment has none', () => {
    expect(loadAppConfig(fixture, env).environments.map((e) => e.scanNamespaces)).toEqual([['team-a', 'team-b'], undefined]);
  });

  it('should refuse a config without discovery settings', () => {
    const file = writeVariant((c) => {
      delete c.discovery;
    });

    expect(() => loadAppConfig(file, env)).toThrow("must have required property 'discovery'");
  });

  it.each([
    ['a negative scan interval', { scanIntervalSec: -1, fetchTimeoutSec: 5, maxSpecMb: 5 }, '/discovery/scanIntervalSec must be >= 0'],
    ['a fetch timeout of 0', { scanIntervalSec: 0, fetchTimeoutSec: 0, maxSpecMb: 5 }, '/discovery/fetchTimeoutSec must be >= 1'],
    ['a spec limit over 50 MB', { scanIntervalSec: 0, fetchTimeoutSec: 5, maxSpecMb: 51 }, '/discovery/maxSpecMb must be <= 50'],
  ])('should refuse %s', (_name, discovery, message) => {
    const file = writeVariant((c) => {
      c.discovery = discovery;
    });

    expect(() => loadAppConfig(file, env)).toThrow(message);
  });

  it.each([
    ['an uppercase namespace', ['Team-a']],
    ['a duplicate namespace', ['team-a', 'team-a']],
  ])('should refuse scan namespaces with %s', (_name, scanNamespaces) => {
    const file = writeVariant((c) => {
      (c.environments as Record<string, unknown>[])[0]!.scanNamespaces = scanNamespaces;
    });

    expect(() => loadAppConfig(file, env)).toThrow(/environments\/0\/scanNamespaces/);
  });

  it('should read the Prometheus URL of the environments that have one and the delay before service metrics are copied', () => {
    const config = loadAppConfig(fixture, env);

    expect(config.environments.map((e) => e.prometheusUrl)).toEqual(['http://prometheus.test:9090', undefined]);
    expect(config.results.serviceMetricsDelaySec).toBeUndefined();
  });

  it.each([
    ['a trailing slash', 'http://prometheus.test:9090/'],
    ['a query', 'http://prometheus.test:9090?x=1'],
    ['credentials', 'http://user:pw@prometheus.test:9090'],
    ['another scheme', 'ftp://prometheus.test'],
  ])('should refuse a Prometheus URL with %s', (_name, url) => {
    const file = writeVariant((c) => {
      (c.environments as Record<string, unknown>[])[0]!.prometheusUrl = url;
    });

    expect(() => loadAppConfig(file, env)).toThrow(/environments\/0\/prometheusUrl/);
  });

  it('should refuse a negative service metrics delay', () => {
    const file = writeVariant((c) => {
      (c.results as Record<string, unknown>).serviceMetricsDelaySec = -1;
    });

    expect(() => loadAppConfig(file, env)).toThrow('/results/serviceMetricsDelaySec must be >= 0');
  });

  it('should read an image pull policy and refuse an unknown one', () => {
    const set = (policy: string): string =>
      writeVariant((c) => {
        (c.kubernetes as Record<string, unknown>).imagePullPolicy = policy;
      });

    expect(loadAppConfig(set('IfNotPresent'), env).kubernetes.imagePullPolicy).toBe('IfNotPresent');
    expect(loadAppConfig(fixture, env).kubernetes.imagePullPolicy).toBeUndefined();
    expect(() => loadAppConfig(set('Sometimes'), env)).toThrow('/kubernetes/imagePullPolicy must be equal to one of the allowed values');
  });

  it('should read a list of scenario images and refuse an empty name, a duplicate and a non-array', () => {
    const set = (images: unknown): string =>
      writeVariant((c) => {
        (c.kubernetes as Record<string, unknown>).scenarioImages = images;
      });

    expect(loadAppConfig(set(['reg/a:1', 'reg/b:2']), env).kubernetes.scenarioImages).toEqual(['reg/a:1', 'reg/b:2']);
    expect(loadAppConfig(fixture, env).kubernetes.scenarioImages).toBeUndefined();
    expect(() => loadAppConfig(set(['reg/a:1', '']), env)).toThrow('/kubernetes/scenarioImages/1 must NOT have fewer than 1 characters');
    expect(() => loadAppConfig(set(['reg/a:1', 'reg/a:1']), env)).toThrow('/kubernetes/scenarioImages must NOT have duplicate items');
    expect(() => loadAppConfig(set('reg/a:1'), env)).toThrow('/kubernetes/scenarioImages must be array');
  });

  it('should read a list of image pull Secret names and refuse an empty name, a duplicate and a non-array', () => {
    const set = (names: unknown): string =>
      writeVariant((c) => {
        (c.kubernetes as Record<string, unknown>).imagePullSecrets = names;
      });

    expect(loadAppConfig(set(['ghcr-pull']), env).kubernetes.imagePullSecrets).toEqual(['ghcr-pull']);
    expect(loadAppConfig(fixture, env).kubernetes.imagePullSecrets).toBeUndefined();
    expect(() => loadAppConfig(set(['ghcr-pull', '']), env)).toThrow('/kubernetes/imagePullSecrets/1 must NOT have fewer than 1 characters');
    expect(() => loadAppConfig(set(['a', 'a']), env)).toThrow('/kubernetes/imagePullSecrets must NOT have duplicate items');
    expect(() => loadAppConfig(set('ghcr-pull'), env)).toThrow('/kubernetes/imagePullSecrets must be array');
  });

  it('should refuse to start without RESTLESS_DB_PASSWORD', () => {
    expect(() => loadAppConfig(fixture, {})).toThrow('RESTLESS_DB_PASSWORD is not set');
  });

  it('should refuse a password in the file', () => {
    const file = writeVariant((c) => {
      (c.db as Record<string, unknown>).password = 'in-the-file';
    });

    expect(() => loadAppConfig(file, env)).toThrow(/\/db must NOT have additional properties/);
  });

  it('should name every schema problem', () => {
    const file = writeVariant((c) => {
      (c.limits as Record<string, unknown>).maxPodsPerRun = 0;
      delete c.environments;
    });

    expect(() => loadAppConfig(file, env)).toThrow(
      /limits\/maxPodsPerRun must be >= 1.*must have required property 'environments'|must have required property 'environments'.*maxPodsPerRun must be >= 1/
    );
  });

  it('should refuse a config without the start grace period of the sweep', () => {
    const file = writeVariant((c) => {
      delete (c.kubernetes as Record<string, unknown>).startGraceSec;
    });

    expect(() => loadAppConfig(file, env)).toThrow("/kubernetes must have required property 'startGraceSec'");
  });

  it('should read the backend URL pods upload their results to', () => {
    expect(loadAppConfig(fixture, env).results).toEqual({
      backendUrl: 'http://restless-backend.restless-test.svc:8080',
      maxUploadMb: 64,
      uploadGraceSec: 30,
      reportRetentionDays: 365,
      requestsRetentionDays: 7,
      requestsBudgetMb: 3072,
    });
  });

  it.each([
    ['requestsRetentionDays', 0],
    ['requestsRetentionDays', 1.5],
    ['requestsBudgetMb', 0],
    ['requestsBudgetMb', -1],
  ])('should refuse %s of %s', (key, value) => {
    const file = writeVariant((c) => {
      (c.results as Record<string, unknown>)[key] = value;
    });

    expect(() => loadAppConfig(file, env)).toThrow(`/results/${key} must be`);
  });

  it('should take the request log settings from the file when it sets them', () => {
    const file = writeVariant((c) => {
      Object.assign(c.results as object, { requestsRetentionDays: 30, requestsBudgetMb: 100 });
    });

    expect(loadAppConfig(file, env).results).toMatchObject({ requestsRetentionDays: 30, requestsBudgetMb: 100 });
  });

  it.each([
    ['a trailing slash', 'http://restless-backend:8080/'],
    ['no scheme', 'restless-backend:8080'],
    ['a query', 'http://restless-backend:8080?a=b'],
    ['credentials', 'http://u:p@restless-backend:8080'],
  ])('should refuse a backend URL with %s', (_name, backendUrl) => {
    const file = writeVariant((c) => {
      c.results = { backendUrl, maxUploadMb: 64, uploadGraceSec: 30, reportRetentionDays: 365 };
    });

    expect(() => loadAppConfig(file, env)).toThrow('/results/backendUrl must match pattern');
  });

  it.each([
    ['0', 0, 'must be >= 1'],
    ['-1', -1, 'must be >= 1'],
    ['1.5', 1.5, 'must be integer'],
    ['513', 513, 'must be <= 512'],
  ])('should refuse a max upload of %s MB', (_name, maxUploadMb, message) => {
    const file = writeVariant((c) => {
      c.results = { backendUrl: 'http://restless-backend:8080', maxUploadMb };
    });

    expect(() => loadAppConfig(file, env)).toThrow(message);
  });

  it('should refuse two environments with the same name', () => {
    const file = writeVariant((c) => {
      const [first] = c.environments as unknown[];
      c.environments = [first, first];
    });

    expect(() => loadAppConfig(file, env)).toThrow('environment "dev" is defined twice');
  });

  it.each([
    ['errorRate 0', { errorRate: 0, p99Ms: 5000 }, /safety\/errorRate/],
    ['errorRate 1.5', { errorRate: 1.5, p99Ms: 5000 }, /safety\/errorRate/],
    ['p99Ms 0', { errorRate: 0.2, p99Ms: 0 }, /safety\/p99Ms/],
  ])('should reject %s', (_name, safety, message) => {
    const file = writeVariant((c) => {
      (c.environments as Record<string, unknown>[])[0]!.safety = safety;
    });

    expect(() => loadAppConfig(file, env)).toThrow(message);
  });

  it('should accept an environment without maxRate, which means no rate limit', () => {
    const file = writeVariant((c) => {
      delete (c.environments as Record<string, unknown>[])[0]!.maxRate;
    });

    expect(loadAppConfig(file, env).environments[0]?.maxRate).toBeUndefined();
  });

  it('should accept errorRate 1', () => {
    const file = writeVariant((c) => {
      (c.environments as Record<string, unknown>[])[0]!.safety = { errorRate: 1, p99Ms: 5000 };
    });

    expect(loadAppConfig(file, env).environments[0]?.safety.errorRate).toBe(1);
  });

  it.each([
    ['maxRate 0', 'maxRate', 0],
    ['isProd as a string', 'isProd', 'yes'],
    ['an uppercase host', 'allowedHosts', ['Httpbin.test']],
    ['a host with a leading dot', 'allowedHosts', ['.httpbin.test']],
    ['a host with a trailing dot', 'allowedHosts', ['httpbin.test.']],
    ['a host with a double dot', 'allowedHosts', ['httpbin..test']],
    ['a host with a leading dash', 'allowedHosts', ['-httpbin.test']],
    ['a host with a port', 'allowedHosts', ['httpbin.test:80']],
    ['no hosts', 'allowedHosts', []],
    ['duplicate hosts', 'allowedHosts', ['a.test', 'a.test']],
  ])('should reject %s', (_name, key, value) => {
    const file = writeVariant((c) => {
      (c.environments as Record<string, unknown>[])[0]![key] = value;
    });

    expect(() => loadAppConfig(file, env)).toThrow(/invalid app config/);
  });

  it('should load an environment auth Secret reference and leave it unset when absent', () => {
    const config = loadAppConfig(fixture, env);

    expect(config.environments[0]?.authSecret).toEqual({ name: 'dev-target-auth', key: 'token' });
    expect(config.environments[1]?.authSecret).toBeUndefined();
  });

  it.each([
    ['an uppercase name', { name: 'Dev-Auth', key: 'token' }],
    ['an underscore in the name', { name: 'dev_auth', key: 'token' }],
    ['an empty name', { name: '', key: 'token' }],
    ['a name ending in a dash', { name: 'dev-', key: 'token' }],
    ['a key with a slash', { name: 'dev-auth', key: 'a/b' }],
    ['an empty key', { name: 'dev-auth', key: '' }],
    ['a missing key', { name: 'dev-auth' }],
    ['an extra property', { name: 'dev-auth', key: 'token', value: 'secret' }],
  ])('should reject an auth Secret with %s', (_name, authSecret) => {
    const file = writeVariant((c) => {
      (c.environments as Record<string, unknown>[])[0]!.authSecret = authSecret;
    });

    expect(() => loadAppConfig(file, env)).toThrow(/invalid app config/);
  });

  it.each(['localhost', 'echo', 'svc.ns.svc.cluster.local'])('should accept the host %s', (host) => {
    const file = writeVariant((c) => {
      (c.environments as Record<string, unknown>[])[0]!.allowedHosts = [host];
    });

    expect(loadAppConfig(file, env).environments[0]?.allowedHosts).toEqual([host]);
  });

  it.each(['1.5Gi', '500m', '2'])('should accept the resource quantity %s', (quantity) => {
    const file = writeVariant((c) => {
      (c.kubernetes as { resources: { limits: Record<string, string> } }).resources.limits.cpu = quantity;
    });

    expect(loadAppConfig(file, env).kubernetes.resources.limits.cpu).toBe(quantity);
  });

  it.each(['abc', '1 Gi', '-1', '1Ti'])('should reject the resource quantity %s', (quantity) => {
    const file = writeVariant((c) => {
      (c.kubernetes as { resources: { limits: Record<string, string> } }).resources.limits.cpu = quantity;
    });

    expect(() => loadAppConfig(file, env)).toThrow(/resources\/limits\/cpu/);
  });

  it.each(['', '   '])('should refuse the blank password %j', (password) => {
    expect(() => loadAppConfig(fixture, withPassword(password))).toThrow('RESTLESS_DB_PASSWORD is not set');
  });

  it('should not leak the password in an error', () => {
    const file = writeVariant((c) => {
      delete c.environments;
    });

    const act = (): unknown => loadAppConfig(file, withPassword('s3cret-value'));

    expect(act).toThrow('invalid app config');
    expect(act).not.toThrow('s3cret-value');
  });

  it('should say when RESTLESS_APP_CONFIG is not set', () => {
    expect(() => loadAppConfig(undefined, env)).toThrow('RESTLESS_APP_CONFIG is not set');
    expect(() => loadAppConfig('', env)).toThrow('RESTLESS_APP_CONFIG is not set');
  });

  it('should name a missing config file', () => {
    const missing = path.join(tmpdir(), 'restless-no-such-dir', 'app.yaml');

    expect(() => loadAppConfig(missing, env)).toThrow(`cannot read app config ${missing}`);
  });

  it('should name a config file with invalid YAML', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'restless-config-')), 'app.yaml');
    writeFileSync(file, 'db: [unclosed\n');

    expect(() => loadAppConfig(file, env)).toThrow(`invalid YAML in app config ${file}`);
  });
});
