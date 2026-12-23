import { describe, it, expect, beforeAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseAllDocuments } from 'yaml';

const chart = fileURLToPath(new URL('../../helm', import.meta.url));
const appConfigDist = fileURLToPath(new URL('../../app/backend/dist/common/appConfig.js', import.meta.url));
const backendEnvMapping = fileURLToPath(
  new URL('../../app/backend/config/custom-environment-variables.json', import.meta.url)
);
const valuesFiles = ['openshift-values.yaml', 'kubernetes-values.yaml', 'kind-values.yaml'];
const RUN_RULES = [
  { apiGroups: ['batch'], resources: ['jobs'], verbs: ['create', 'list', 'patch', 'delete'] },
  { apiGroups: [''], resources: ['pods'], verbs: ['list'] },
  { apiGroups: [''], resources: ['secrets'], verbs: ['create'] },
  { apiGroups: [''], resources: ['configmaps'], verbs: ['create'] },
];

const hasHelm = spawnSync('helm', ['version', '--short']).status === 0;
if (!hasHelm && process.env.CI) {
  throw new Error('helm is required in CI to check the chart');
}
if (!hasHelm) {
  console.warn('tests/helm skipped: helm is not installed');
}

function helmTemplate(args) {
  const res = spawnSync('helm', ['template', 'restless', chart, '-n', 'restless', ...args], { encoding: 'utf8' });
  return { status: res.status, stderr: res.stderr, stdout: res.stdout };
}

function render(valuesFile, extra = []) {
  const res = helmTemplate(['-f', join(chart, 'ci', valuesFile), ...extra]);
  if (res.status !== 0) {
    throw new Error(`helm template failed: ${res.stderr}`);
  }
  const objects = parseAllDocuments(res.stdout)
    .map((doc) => doc.toJS())
    .filter(Boolean);
  return { text: res.stdout, objects, ofKind: (kind) => objects.filter((o) => o.kind === kind) };
}

describe.skipIf(!hasHelm)('helm chart', () => {
  let loadAppConfig;

  beforeAll(async () => {
    if (!existsSync(appConfigDist)) {
      throw new Error('app/backend/dist is missing: run npm ci and npm run build in app/backend');
    }
    ({ loadAppConfig } = await import(pathToFileURL(appConfigDist).href));
  });

  describe.each(valuesFiles)('with %s', (valuesFile) => {
    let out;
    let pod;
    let backend;
    let appConfig;

    beforeAll(() => {
      out = render(valuesFile);
      pod = out.ofKind('Deployment')[0]?.spec.template.spec;
      backend = pod?.containers[0];
      appConfig = out.ofKind('ConfigMap')[0]?.data['app.yaml'];
    });

    it('runs exactly one replica, replaced rather than rolled', () => {
      const deployments = out.ofKind('Deployment');
      expect(deployments).toHaveLength(1);
      expect(deployments[0].spec.replicas).toBe(1);
      expect(deployments[0].spec.strategy.type).toBe('Recreate');
    });

    it('copies the scenarios, then migrates, then starts the backend with the config and the scenarios read-only', () => {
      const names = pod.initContainers.map((c) => c.name);
      expect([names[0], names.at(-1)]).toEqual(['scenarios', 'migrate']);
      const scenariosVolume = pod.initContainers[0].volumeMounts[0].name;
      expect(backend.volumeMounts).toContainEqual(expect.objectContaining({ name: scenariosVolume, readOnly: true }));
      expect(backend.volumeMounts).toContainEqual(expect.objectContaining({ mountPath: '/etc/restless/app.yaml', readOnly: true }));
      for (const container of [backend, pod.initContainers.at(-1)]) {
        const env = Object.fromEntries(container.env.map((e) => [e.name, e]));
        expect(env.RESTLESS_APP_CONFIG.value).toBe('/etc/restless/app.yaml');
        expect(env.RESTLESS_DB_PASSWORD.value).toBeUndefined();
        expect(env.RESTLESS_DB_PASSWORD.valueFrom.secretKeyRef).toMatchObject({ name: expect.any(String), key: expect.any(String) });
      }
    });

    it('configures the backend through its environment only, with tracing off unless enabled', () => {
      const names = backend.env.map((e) => e.name);
      expect(names).toEqual(expect.arrayContaining(['SERVER_PORT', 'LOG_LEVEL', 'TELEMETRY_TRACING_ENABLED']));
      expect(names.filter((n) => n.startsWith('CONFIG_'))).toEqual([]);
      expect(names).not.toContain('TELEMETRY_TRACING_URL');

      const tracedEnv = (extra) =>
        Object.fromEntries(
          render(valuesFile, ['--set', 'env.tracing.enabled=true', ...extra])
            .ofKind('Deployment')[0]
            .spec.template.spec.containers[0].env.map((e) => [e.name, e.value])
        );
      expect(tracedEnv(['--set', 'env.tracing.url=http://collector:4318/v1/traces'])).toMatchObject({
        TELEMETRY_TRACING_ENABLED: 'true',
        TELEMETRY_TRACING_URL: 'http://collector:4318/v1/traces',
      });
      expect(tracedEnv([]).TELEMETRY_TRACING_URL).toBe('http://localhost:4318/v1/traces');
    });

    it('sets only backend settings that the backend maps from its environment', () => {
      const mapped = JSON.stringify(JSON.parse(readFileSync(backendEnvMapping, 'utf8')));
      const traced = render(valuesFile, ['--set', 'env.tracing.enabled=true']);
      const names = traced.ofKind('Deployment')[0].spec.template.spec.containers[0].env.map((e) => e.name);
      const settings = names.filter((n) => /^(SERVER|LOG|TELEMETRY)_/.test(n));
      expect(settings).toEqual(expect.arrayContaining(['SERVER_PORT', 'LOG_LEVEL', 'TELEMETRY_TRACING_URL']));
      expect(settings.filter((n) => !mapped.includes(`"${n}"`))).toEqual([]);
    });

    it('copies the scenarios from the runs image with cp when no scenario images are listed', () => {
      const empty = render(valuesFile, ['--set-json', 'appConfig.kubernetes.scenarioImages=[]']);
      const init = empty.ofKind('Deployment')[0].spec.template.spec.initContainers;

      expect(init.map((c) => c.name)).toEqual(['scenarios', 'migrate']);
      expect(init[0].command).toEqual(['cp', '-r', '/scenarios/.', '/work/scenarios/']);
    });

    it('stacks the runtime and each listed scenario image into the scenarios folder before migrating', () => {
      const listed = render(valuesFile, ['--set-json', 'appConfig.kubernetes.scenarioImages=["reg/a:1","reg/b:2"]']);
      const spec = listed.ofKind('Deployment')[0].spec.template.spec;
      const runsImage = pod.initContainers[0].image;

      expect(spec.initContainers.map((c) => c.name)).toEqual(['scenarios', 'scenarios-0', 'scenarios-1', 'migrate']);
      expect(spec.initContainers.slice(0, 3).map((c) => [c.image, c.command])).toEqual([
        [runsImage, ['restless-load-scenarios', '--runtime', '/work/scenarios']],
        ['reg/a:1', ['restless-load-scenarios', '/work/scenarios']],
        ['reg/b:2', ['restless-load-scenarios', '/work/scenarios']],
      ]);
      for (const c of spec.initContainers.slice(0, 3)) {
        expect(c.volumeMounts).toEqual([{ name: 'scenarios', mountPath: '/work/scenarios' }]);
        expect(c.securityContext).toEqual(pod.initContainers[0].securityContext);
      }
      expect(listed.ofKind('ConfigMap')[0].data['app.yaml']).toMatch(/scenarioImages:\s+- reg\/a:1\s+- reg\/b:2/);
    });

    it('renders no scenario check Job when no scenario images are listed', () => {
      const empty = render(valuesFile, ['--set-json', 'appConfig.kubernetes.scenarioImages=[]']);
      expect(empty.ofKind('Job')).toEqual([]);
    });

    it('checks each listed scenario image against the runs image before install and upgrade', () => {
      const listed = render(valuesFile, ['--set-json', 'appConfig.kubernetes.scenarioImages=["reg/a:1","reg/b:2"]']);
      const jobs = listed.ofKind('Job');
      expect(jobs).toHaveLength(1);
      const [job] = jobs;
      const spec = job.spec.template.spec;
      const runsImage = pod.initContainers[0].image;
      const script = readFileSync(join(chart, 'files', 'check-scenario-image.sh'), 'utf8');

      expect(job.metadata.annotations).toEqual({
        'helm.sh/hook': 'pre-install,pre-upgrade',
        'helm.sh/hook-delete-policy': 'before-hook-creation,hook-succeeded',
      });
      expect(job.spec.backoffLimit).toBe(0);
      expect(spec.restartPolicy).toBe('Never');
      expect(spec.imagePullSecrets).toEqual(pod.imagePullSecrets);
      expect(spec.initContainers.map((c) => [c.image, c.command])).toEqual([
        [runsImage, ['cp', '/scenarios/version.txt', '/work/version.txt']],
      ]);
      expect(spec.containers.map((c) => [c.image, c.command, c.env])).toEqual([
        ['reg/a:1', ['sh', '-c', script], [{ name: 'IMAGE', value: 'reg/a:1' }]],
        ['reg/b:2', ['sh', '-c', script], [{ name: 'IMAGE', value: 'reg/b:2' }]],
      ]);
      for (const c of [...spec.initContainers, ...spec.containers]) {
        expect(c.securityContext).toEqual(pod.initContainers[0].securityContext);
      }
    });

    it('keeps the scenario check pod out of the Service', () => {
      const listed = render(valuesFile, ['--set-json', 'appConfig.kubernetes.scenarioImages=["reg/a:1"]']);
      const labels = listed.ofKind('Job')[0].spec.template.metadata.labels;
      const selector = listed.ofKind('Service')[0].spec.selector;

      expect(labels['app.kubernetes.io/instance']).toBe(selector['app.kubernetes.io/instance']);
      expect(Object.entries(selector).every(([key, value]) => labels[key] === value)).toBe(false);
    });

    it('renders no password and no Secret', () => {
      expect(out.ofKind('Secret')).toEqual([]);
      const literalPasswords = out.objects
        .flatMap((o) => [...(o.spec?.template?.spec?.containers ?? []), ...(o.spec?.template?.spec?.initContainers ?? [])])
        .flatMap((c) => c.env ?? [])
        .filter((e) => /PASSWORD/i.test(e.name) && e.value !== undefined);
      expect(literalPasswords).toEqual([]);
      expect(appConfig).not.toMatch(/password/i);
    });

    it('renders an app.yaml the backend accepts, with the copied scenarios and a backend URL', () => {
      const config = loadAppConfig(writeTemp(appConfig), { RESTLESS_DB_PASSWORD: 'dummy' });

      expect(config.scenariosDir).toBe('/work/scenarios');
      expect(config.results.backendUrl).toMatch(/^https?:\/\//);
    });

    it('grants only the rights the backend uses, in namespaced Roles', () => {
      const config = loadAppConfig(writeTemp(appConfig), { RESTLESS_DB_PASSWORD: 'dummy' });
      const runNs = config.kubernetes.namespace;
      const scanNs = [...new Set(config.environments.flatMap((e) => e.scanNamespaces ?? []))].sort();
      const roles = out.ofKind('Role');
      const bindings = out.ofKind('RoleBinding');
      const sa = out.ofKind('ServiceAccount');

      expect(out.ofKind('ClusterRole')).toEqual([]);
      expect(out.ofKind('ClusterRoleBinding')).toEqual([]);
      expect(sa).toHaveLength(1);
      expect(pod.serviceAccountName).toBe(sa[0].metadata.name);

      const runRole = roles.filter((r) => r.metadata.namespace === runNs && r.rules.some((rule) => rule.resources.includes('jobs')));
      expect(runRole).toHaveLength(1);
      expect(runRole[0].rules).toEqual(RUN_RULES);

      const scanRoles = roles.filter((r) => r !== runRole[0]);
      expect(scanRoles.map((r) => r.metadata.namespace).sort()).toEqual(scanNs);
      for (const role of scanRoles) {
        expect(role.rules).toEqual([{ apiGroups: [''], resources: ['services'], verbs: ['list'] }]);
      }

      expect(bindings).toHaveLength(roles.length);
      for (const role of roles) {
        const binding = bindings.find((b) => b.metadata.namespace === role.metadata.namespace && b.roleRef.name === role.metadata.name);
        expect(binding.roleRef.kind).toBe('Role');
        expect(binding.subjects).toEqual([{ kind: 'ServiceAccount', name: sa[0].metadata.name, namespace: 'restless' }]);
      }
    });

    it('renders only the standard labels, and the scrape annotations', () => {
      for (const o of out.objects) {
        expect(o.metadata.labels, `${o.kind} ${o.metadata.name}`).toMatchObject({
          'app.kubernetes.io/name': 'restless',
          'app.kubernetes.io/instance': 'restless',
        });
        const extra = Object.keys(o.metadata.labels).filter((l) => l !== 'helm.sh/chart' && !l.startsWith('app.kubernetes.io/'));
        expect(extra, `${o.kind} ${o.metadata.name}`).toEqual([]);
      }
      expect(out.ofKind('Deployment')[0].spec.template.metadata.annotations).toMatchObject({
        'prometheus.io/scrape': 'true',
        'prometheus.io/port': String(backend.ports[0].containerPort),
        'prometheus.io/path': '/metrics',
      });
    });

    it('restarts the pod when the rendered config changes', () => {
      const checksum = out.ofKind('Deployment')[0].spec.template.metadata.annotations['checksum/config'];
      expect(checksum).toBe(createHash('sha256').update(appConfig).digest('hex'));

      const changed = render(valuesFile, ['--set', 'appConfig.limits.maxConcurrentRuns=7']);
      expect(changed.ofKind('Deployment')[0].spec.template.metadata.annotations['checksum/config']).not.toBe(checksum);
    });

    it('runs every container non-root, without privilege escalation or capabilities, on a read-only root', () => {
      expect(pod.securityContext).toMatchObject({ runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } });
      expect(pod.securityContext).not.toHaveProperty('runAsUser');
      expect(pod.securityContext).not.toHaveProperty('fsGroup');
      for (const container of [...pod.initContainers, ...pod.containers]) {
        expect(container.securityContext, container.name).toMatchObject({
          allowPrivilegeEscalation: false,
          capabilities: { drop: ['ALL'] },
          readOnlyRootFilesystem: true,
        });
        expect(container.securityContext, container.name).not.toHaveProperty('runAsUser');
      }
      const tmpVolume = pod.volumes.find((v) => v.emptyDir !== undefined && v.name === 'tmp');
      expect(tmpVolume).toBeDefined();
      for (const container of [pod.initContainers.find((c) => c.name === 'migrate'), backend]) {
        expect(container.volumeMounts, container.name).toContainEqual({ name: 'tmp', mountPath: '/tmp' });
      }
    });
  });

  it('serves through a Route on OpenShift and an Ingress elsewhere', () => {
    const openshift = render('openshift-values.yaml');
    expect(openshift.ofKind('Route')).toHaveLength(1);
    expect(openshift.ofKind('Ingress')).toEqual([]);

    const kubernetes = render('kubernetes-values.yaml');
    expect(kubernetes.ofKind('Ingress')).toHaveLength(1);
    expect(kubernetes.ofKind('Route')).toEqual([]);
  });

  it('sets every default CPU limit to 4 times its request, as the org clusters require', () => {
    const cores = (cpu) => (String(cpu).endsWith('m') ? parseInt(cpu, 10) / 1000 : Number(cpu));
    const out = render('openshift-values.yaml');
    const pod = out.ofKind('Deployment')[0].spec.template.spec;
    const runPods = parseAllDocuments(out.ofKind('ConfigMap')[0].data['app.yaml'])[0].toJS().kubernetes.resources;
    for (const { name, resources } of [...pod.initContainers, ...pod.containers, { name: 'run pods', resources: runPods }]) {
      expect(cores(resources.limits.cpu), name).toBe(4 * cores(resources.requests.cpu));
    }
  });

  it('lets the global cloud provider flavor win', () => {
    const out = render('kubernetes-values.yaml', ['--set', 'global.cloudProvider.flavor=openshift']);
    expect(out.ofKind('Route')).toHaveLength(1);
    expect(out.ofKind('Ingress')).toEqual([]);
  });

  it('defaults the backend URL to the Service in the release namespace', () => {
    const out = render('openshift-values.yaml', ['--set', 'appConfig.results.backendUrl=']);
    const service = out.ofKind('Service')[0];
    const appConfig = out.ofKind('ConfigMap')[0].data['app.yaml'];
    expect(appConfig).toContain(`backendUrl: http://${service.metadata.name}.restless.svc.cluster.local:${service.spec.ports[0].port}`);
  });

  it("renders an environment's Prometheus URL into the config, and none for an environment without one", () => {
    const appConfig = render('kubernetes-values.yaml').ofKind('ConfigMap')[0].data['app.yaml'];
    const config = loadAppConfig(writeTemp(appConfig), { RESTLESS_DB_PASSWORD: 'dummy' });

    expect(config.environments.map((e) => e.prometheusUrl)).toEqual(['http://prometheus.monitoring.svc.cluster.local:9090', undefined]);
  });

  it('mounts each environment token Secret read-only at /etc/restless/auth/<name>, and nothing for an environment without one', () => {
    const pod = render('kubernetes-values.yaml').ofKind('Deployment')[0].spec.template.spec;
    const backend = pod.containers.find((c) => c.name === 'backend');
    const mounts = backend.volumeMounts.filter((m) => m.mountPath.startsWith('/etc/restless/auth/'));
    const volumes = pod.volumes.filter((v) => v.secret);

    expect(mounts).toEqual([{ name: 'auth-1', mountPath: '/etc/restless/auth/prod', readOnly: true }]);
    expect(volumes).toEqual([{ name: 'auth-1', secret: { secretName: 'target-auth', optional: true, items: [{ key: 'token', path: 'token' }] } }]);
  });

  it('adds podLabels and podAnnotations to the pod only, never to the selector', () => {
    const deployment = render('kubernetes-values.yaml', [
      '--set', 'podLabels.team=load',
      '--set', 'podAnnotations.note=hi',
    ]).ofKind('Deployment')[0];

    expect(deployment.spec.template.metadata.labels).toMatchObject({ team: 'load' });
    expect(deployment.spec.template.metadata.annotations).toMatchObject({ note: 'hi' });
    expect(deployment.metadata.labels).not.toHaveProperty('team');
    expect(deployment.spec.selector.matchLabels).toEqual({
      'app.kubernetes.io/name': 'restless',
      'app.kubernetes.io/instance': 'restless',
    });
  });

  it('renders no scrape annotations when metrics.scrape is false', () => {
    const annotations = render('kubernetes-values.yaml', ['--set', 'metrics.scrape=false']).ofKind('Deployment')[0].spec.template
      .metadata.annotations;
    expect(Object.keys(annotations).filter((a) => a.startsWith('prometheus.io/'))).toEqual([]);
  });

  it.each([
    [['--set', 'db.secretName='], /db\.secretName/],
    [['--set', 'appConfig.environments=null'], /appConfig\.environments/],
  ])('refuses to render with %j', (extra, message) => {
    const res = helmTemplate(['-f', join(chart, 'ci', 'kubernetes-values.yaml'), ...extra]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(message);
  });
});

function writeTemp(text) {
  const file = join(mkdtempSync(join(tmpdir(), 'restless-chart-')), 'app.yaml');
  writeFileSync(file, text);
  return file;
}

describe('check-scenario-image.sh', () => {
  const script = join(chart, 'files', 'check-scenario-image.sh');
  const dir = mkdtempSync(join(tmpdir(), 'scenario-check-'));
  writeFileSync(join(dir, 'version.txt'), '0.4.0\n');

  function check(marker) {
    writeFileSync(join(dir, 'marker.yaml'), marker);
    const env = { ...process.env, IMAGE: 'reg/a:1', VERSION_FILE: join(dir, 'version.txt'), MARKER: join(dir, 'marker.yaml') };
    return spawnSync('sh', [script], { encoding: 'utf8', env });
  }

  it.each([
    ['the same version', 'name: r\nrunner: 0.4.0\n'],
    ['another patch version, quoted', 'name: r\nrunner: "0.4.2"\n'],
  ])('passes a marker with %s', (_, marker) => {
    expect(check(marker).status).toBe(0);
  });

  it.each([
    ['another minor version', 'name: r\nrunner: 0.3.0\n', 'built for runner 0.3.0, but appConfig.kubernetes.image is runner 0.4.0'],
    ['another major version', 'runner: 1.4.0\n', 'built for runner 1.4.0'],
    ['no runner', 'name: r\n', 'built for runner unknown'],
  ])('fails a marker with %s', (_, marker, message) => {
    const res = check(marker);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(message);
  });
});
