import path from 'node:path';
import type { V1EnvVar } from '@kubernetes/client-node';
import { describe, it, expect } from 'vitest';
import { loadAppConfig } from '@common/appConfig';
import { buildJob, buildSourcesConfigMap, buildUploadSecret } from '@src/runs/models/jobSpec';
import type { RunPlan } from '@src/runs/models/planning';

const config = loadAppConfig(path.resolve('tests/fixtures/app.test.yaml'), process.env);

const plan = (pods: number): RunPlan => ({
  run: {
    runId: 'abc-1',
    items: [{ scenario: 'httpbin', profile: 'load', rate: 150, durationSec: 60 }],
    targets: { httpbin: 'http://httpbin.test' },
    safety: { errorRate: 0.2, p99Ms: 5000 },
  },
  environment: config.environments[0]!,
  startedBy: 'unit',
  peakRate: 150,
  pods,
  deadlineSec: 180,
  lockKeys: ['http://httpbin.test'],
});

const env = (pods: number): Record<string, string | undefined> =>
  Object.fromEntries(
    (buildJob(plan(pods), config.kubernetes, config.results).spec?.template.spec?.containers[0]?.env ?? []).map((e) => [e.name, e.value])
  );

const containerEnv = (p: RunPlan): V1EnvVar[] => buildJob(p, config.kubernetes, config.results).spec?.template.spec?.containers[0]?.env ?? [];

describe('buildJob', () => {
  it('should build an Indexed Job with one completion per pod, no retries and the hard time limit', () => {
    const job = buildJob(plan(2), config.kubernetes, config.results);

    expect(job.metadata).toEqual({ name: 'restless-abc-1', labels: { 'restless/run-id': 'abc-1' } });
    expect(job.spec).toMatchObject({
      completionMode: 'Indexed',
      suspend: true,
      completions: 2,
      parallelism: 2,
      backoffLimit: 0,
      activeDeadlineSeconds: 180,
      template: {
        metadata: { labels: { 'restless/run-id': 'abc-1' } },
        spec: { restartPolicy: 'Never', terminationGracePeriodSeconds: 60, volumes: [{ name: 'results', emptyDir: {} }] },
      },
    });
    expect(job.spec?.template.spec?.containers[0]).toMatchObject({
      image: 'restless-runner:test',
      resources: { requests: { cpu: '100m', memory: '64Mi' }, limits: { cpu: '1', memory: '256Mi' } },
      ports: [
        { name: 'k6-api', containerPort: 6565 },
        { name: 'k6-dashboard', containerPort: 5665 },
      ],
      volumeMounts: [{ name: 'results', mountPath: '/results' }],
    });
  });

  it('should pass the run config and pod count to every pod', () => {
    expect(JSON.parse(env(2).RESTLESS_RUN ?? '{}')).toEqual(plan(2).run);
    expect(env(2).RESTLESS_POD_COUNT).toBe('2');
    expect(env(2).RESTLESS_RESULTS_DIR).toBe('/results');
  });

  it('should tell every pod the start and termination grace its setup and teardown waits use', () => {
    expect(env(2).RESTLESS_START_GRACE_SEC).toBe('120');
    expect(env(2).RESTLESS_TERMINATION_GRACE_SEC).toBe('60');
  });

  it('should tell every pod its run id and where to upload its results', () => {
    expect(env(1).RESTLESS_RUN_ID).toBe('abc-1');
    expect(env(1).RESTLESS_BACKEND_URL).toBe('http://restless-backend.restless-test.svc:8080');
    expect(env(1).RESTLESS_REQUESTS_MAX_BYTES).toBe(String(config.results.requestsBudgetMb * 1_048_576));
    expect(env(1).RESTLESS_REQUESTS_PART_BYTES).toBe(String(config.results.maxUploadMb * 1_048_576));
    expect(containerEnv(plan(1)).find((e) => e.name === 'RESTLESS_UPLOAD_TOKEN')).toEqual({
      name: 'RESTLESS_UPLOAD_TOKEN',
      valueFrom: { secretKeyRef: { name: 'restless-abc-1', key: 'token' } },
    });
  });

  it('should keep the cluster autoscaler from evicting a pod mid-run', () => {
    const template = buildJob(plan(2), config.kubernetes, config.results).spec?.template;

    expect(template?.metadata?.annotations).toEqual({ 'cluster-autoscaler.kubernetes.io/safe-to-evict': 'false' });
  });

  it.each([
    ['a tag', 'registry.test/restless-runner:master', 'Always'],
    ['a tag on a registry with a port', 'registry.test:5000/restless-runner:master', 'Always'],
    ['no tag', 'registry.test/restless-runner', 'Always'],
    ['a digest', `registry.test/restless-runner@sha256:${'a'.repeat(64)}`, 'IfNotPresent'],
    ['a tag and a digest', `registry.test/restless-runner:master@sha256:${'b'.repeat(64)}`, 'IfNotPresent'],
  ])('should pull an image named by %s (%s) with %s', (_, image, policy) => {
    const container = buildJob(plan(1), { ...config.kubernetes, image }, config.results).spec?.template.spec?.containers[0];

    expect(container?.imagePullPolicy).toBe(policy);
  });

  it('should use the configured pull policy over the one the image name implies', () => {
    const k8s = { ...config.kubernetes, image: 'restless-runner:dev', imagePullPolicy: 'IfNotPresent' as const };

    expect(buildJob(plan(1), k8s, config.results).spec?.template.spec?.containers[0]?.imagePullPolicy).toBe('IfNotPresent');
  });

  it('should add no scenario init containers, volume or env when no scenario images are listed', () => {
    for (const k8s of [config.kubernetes, { ...config.kubernetes, scenarioImages: [] }]) {
      const pod = buildJob(plan(1), k8s, config.results).spec?.template.spec;

      expect(pod?.initContainers).toBeUndefined();
      expect(pod?.volumes).toEqual([{ name: 'results', emptyDir: {} }]);
      expect(pod?.containers[0]?.env).not.toContainEqual(expect.objectContaining({ name: 'RESTLESS_SCENARIOS_DIR' }));
      expect(pod?.containers[0]?.volumeMounts).toEqual([{ name: 'results', mountPath: '/results' }]);
    }
  });

  it('should stack the runtime and each scenario image into one folder the k6 container runs from', () => {
    const images = [`reg/a@sha256:${'a'.repeat(64)}`, 'reg/b:1.0.0'];
    const pod = buildJob(plan(1), { ...config.kubernetes, scenarioImages: images }, config.results).spec?.template.spec;

    expect(pod?.initContainers?.map((c) => [c.image, c.command, c.imagePullPolicy])).toEqual([
      [config.kubernetes.image, ['restless-load-scenarios', '--runtime', '/work/scenarios'], 'Always'],
      [images[0], ['restless-load-scenarios', '/work/scenarios'], 'IfNotPresent'],
      [images[1], ['restless-load-scenarios', '/work/scenarios'], 'Always'],
    ]);
    expect(pod?.containers[0]?.env).toContainEqual({ name: 'RESTLESS_SCENARIOS_DIR', value: '/work/scenarios' });
    expect(pod?.containers[0]?.volumeMounts).toContainEqual({ name: 'scenarios', mountPath: '/work/scenarios' });
    expect(pod?.volumes).toContainEqual({ name: 'scenarios', emptyDir: {} });

    pod?.initContainers?.forEach((c) => {
      expect(c.securityContext).toEqual(pod.containers[0]?.securityContext);
      expect(c.resources).toEqual(config.kubernetes.resources);
      expect(c.volumeMounts).toEqual([{ name: 'scenarios', mountPath: '/work/scenarios' }]);
    });
  });

  it('should give run pods the listed image pull Secrets, and none when the list is absent or empty', () => {
    const pod = (k8s: typeof config.kubernetes) => buildJob(plan(1), k8s, config.results).spec?.template.spec;

    expect(pod({ ...config.kubernetes, imagePullSecrets: ['ghcr-pull', 'other'] })?.imagePullSecrets).toEqual([
      { name: 'ghcr-pull' },
      { name: 'other' },
    ]);

    for (const k8s of [config.kubernetes, { ...config.kubernetes, imagePullSecrets: [] }]) {
      expect(pod(k8s)).not.toHaveProperty('imagePullSecrets');
    }
  });

  it('should make the k6 dashboard stream 2 second windows', () => {
    expect(env(1).K6_WEB_DASHBOARD_PERIOD).toBe('2s');
  });

  it('should turn goals off in multi-pod runs and leave the variable unset for one pod', () => {
    expect(env(2).RESTLESS_GOALS).toBe('off');
    expect(env(1)).not.toHaveProperty('RESTLESS_GOALS');
  });

  describe('auth token', () => {
    const withSecret = (): RunPlan => ({
      ...plan(1),
      environment: { ...config.environments[0]!, authSecret: { name: 'dev-target-auth', key: 'token' } },
    });

    it('should reference the environment Secret, never carry the value', () => {
      const entry = containerEnv(withSecret()).find((e) => e.name === 'RESTLESS_AUTH_TOKEN');

      expect(entry).toEqual({ name: 'RESTLESS_AUTH_TOKEN', valueFrom: { secretKeyRef: { name: 'dev-target-auth', key: 'token' } } });
    });

    it('should not set the variable when the environment has no auth Secret', () => {
      expect(containerEnv({ ...plan(1), environment: config.environments[1]! }).map((e) => e.name)).not.toContain('RESTLESS_AUTH_TOKEN');
    });

    it('should leave no literal value for the token anywhere in the serialised Job', () => {
      const json = JSON.stringify(buildJob(withSecret(), config.kubernetes, config.results));

      expect(json).toContain('"name":"RESTLESS_AUTH_TOKEN","valueFrom":{"secretKeyRef"');
      expect(json).not.toMatch(/"RESTLESS_AUTH_TOKEN"[^}]*"value":/);
    });
  });

  describe('sources', () => {
    const volumes = (withSources: boolean) => buildJob(plan(1), config.kubernetes, config.results, withSources).spec?.template.spec;

    it('should mount the run ConfigMap read-only at /restless/run when the run has sources', () => {
      expect(volumes(true)?.volumes).toEqual([
        { name: 'results', emptyDir: {} },
        { name: 'run', configMap: { name: 'restless-abc-1' } },
      ]);
      expect(volumes(true)?.containers[0]?.volumeMounts).toEqual([
        { name: 'results', mountPath: '/results' },
        { name: 'run', mountPath: '/restless/run', readOnly: true },
      ]);
    });

    it('should mount nothing extra without sources', () => {
      expect(volumes(false)?.volumes).toEqual([{ name: 'results', emptyDir: {} }]);
      expect(volumes(false)?.containers[0]?.volumeMounts).toEqual([{ name: 'results', mountPath: '/results' }]);
    });

    it('should hold the gzip as base64 binaryData named like the Job, owned by it', () => {
      const job = { ...buildJob(plan(1), config.kubernetes, config.results) };
      job.metadata = { ...job.metadata, uid: 'job-uid' };

      expect(buildSourcesConfigMap(job, Buffer.from([0x1f, 0x8b, 0xff]))).toEqual({
        apiVersion: 'v1',
        kind: 'ConfigMap',
        metadata: {
          name: 'restless-abc-1',
          labels: { 'restless/run-id': 'abc-1' },
          ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: 'restless-abc-1', uid: 'job-uid' }],
        },
        binaryData: { 'sources.json.gz': 'H4v/' },
      });
    });

    it('should refuse a Job without a uid', () => {
      expect(() => buildSourcesConfigMap(buildJob(plan(1), config.kubernetes, config.results), Buffer.from('x'))).toThrow('has no uid');
    });
  });

  describe('upload Secret', () => {
    it('should hold the token under the name the pods read, owned by the Job so it goes with it', () => {
      const job = { ...buildJob(plan(1), config.kubernetes, config.results) };
      job.metadata = { ...job.metadata, uid: 'job-uid' };

      expect(buildUploadSecret(job, 'secret-token')).toEqual({
        apiVersion: 'v1',
        kind: 'Secret',
        metadata: {
          name: 'restless-abc-1',
          labels: { 'restless/run-id': 'abc-1' },
          ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: 'restless-abc-1', uid: 'job-uid' }],
        },
        type: 'Opaque',
        stringData: { token: 'secret-token' },
      });
    });

    it('should refuse a Job without a uid', () => {
      expect(() => buildUploadSecret(buildJob(plan(1), config.kubernetes, config.results), 't')).toThrow('has no uid');
    });
  });

  describe('hardening', () => {
    it('should not mount the service account token and should drop privileges', () => {
      const pod = buildJob(plan(1), config.kubernetes, config.results).spec?.template.spec;

      expect(pod?.automountServiceAccountToken).toBe(false);
      expect(pod?.containers[0]?.securityContext).toEqual({
        allowPrivilegeEscalation: false,
        capabilities: { drop: ['ALL'] },
        runAsNonRoot: true,
        seccompProfile: { type: 'RuntimeDefault' },
      });
    });
  });

  describe('Job name', () => {
    const withId = (runId: string): RunPlan => ({ ...plan(1), run: { ...plan(1).run, runId } });

    it('should accept a lowercase label that keeps the name within 63 characters', () => {
      const runId = 'a'.repeat(54);

      expect(buildJob(withId(runId), config.kubernetes, config.results).metadata?.name).toBe(`restless-${runId}`);
    });

    it.each([['a'.repeat(55)], ['Upper'], ['has_underscore'], ['-leading'], ['trailing-'], ['dot.ted'], ['']])(
      'should refuse the run id "%s"',
      (runId) => {
        expect(() => buildJob(withId(runId), config.kubernetes, config.results)).toThrow('not a valid Job name');
      }
    );
  });
});
