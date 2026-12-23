import { ApiException, KubeConfig, type V1ConfigMap, type V1Job, type V1Secret } from '@kubernetes/client-node';
import { describe, it, expect, vi } from 'vitest';
import { K8sKubeClient, kubeErrorMessage } from '@src/kube/kubeClient';

const NAMESPACE = 'restless-test';
const CREATED = new Date('2026-11-17T12:00:00Z');

const notFound = (): ApiException<string> => new ApiException(404, 'Unknown API Status Code!', '{"kind":"Status","message":"not found"}', {});
const forbidden = (): ApiException<string> =>
  new ApiException(403, 'Unknown API Status Code!', '{"kind":"Status","message":"jobs.batch is forbidden"}', {});

const stubs = () => {
  const batch = {
    createNamespacedJob: vi.fn().mockResolvedValue({ metadata: { name: 'restless-a', uid: 'u-1' } }),
    patchNamespacedJob: vi.fn().mockResolvedValue({}),
    readNamespacedJob: vi.fn().mockResolvedValue({ metadata: { name: 'restless-a' } }),
    listNamespacedJob: vi.fn().mockResolvedValue({ items: [{ metadata: { name: 'restless-a' } }] }),
    deleteNamespacedJob: vi.fn().mockResolvedValue({}),
  };
  const core = {
    listNamespacedPod: vi.fn().mockResolvedValue({ items: [] }),
    createNamespacedSecret: vi.fn().mockResolvedValue({}),
    createNamespacedConfigMap: vi.fn().mockResolvedValue({}),
    listNamespacedService: vi.fn().mockResolvedValue({ items: [] }),
  };
  return { batch, core, client: new K8sKubeClient(batch, core, NAMESPACE) };
};

describe('K8sKubeClient', () => {
  it('should create the Job in the run namespace and return it with its uid', async () => {
    const { batch, client } = stubs();
    const job: V1Job = { metadata: { name: 'restless-a' } };

    await expect(client.createJob(job)).resolves.toEqual({ metadata: { name: 'restless-a', uid: 'u-1' } });
    expect(batch.createNamespacedJob).toHaveBeenCalledWith({ namespace: NAMESPACE, body: job });
  });

  it('should create a Secret in the run namespace', async () => {
    const { core, client } = stubs();
    const secret: V1Secret = { metadata: { name: 'restless-a' }, stringData: { token: 't' } };

    await client.createSecret(secret);

    expect(core.createNamespacedSecret).toHaveBeenCalledWith({ namespace: NAMESPACE, body: secret });
  });

  it('should create a ConfigMap in the run namespace', async () => {
    const { core, client } = stubs();
    const configMap: V1ConfigMap = { metadata: { name: 'restless-a' }, binaryData: { 'sources.json.gz': 'H4sI' } };

    await client.createConfigMap(configMap);

    expect(core.createNamespacedConfigMap).toHaveBeenCalledWith({ namespace: NAMESPACE, body: configMap });
  });

  it('should resume a suspended Job with a JSON patch', async () => {
    const { batch, client } = stubs();

    await client.resumeJob('restless-a');

    expect(batch.patchNamespacedJob).toHaveBeenCalledWith({
      name: 'restless-a',
      namespace: NAMESPACE,
      body: [{ op: 'replace', path: '/spec/suspend', value: false }],
    });

    batch.patchNamespacedJob.mockRejectedValueOnce(notFound());

    await expect(client.resumeJob('restless-a')).resolves.toBeUndefined();

    batch.patchNamespacedJob.mockRejectedValueOnce(forbidden());

    await expect(client.resumeJob('restless-a')).rejects.toBeInstanceOf(ApiException);
  });

  it('should get a Job by name, and undefined when it does not exist', async () => {
    const { batch, client } = stubs();

    await expect(client.getJob('restless-a')).resolves.toEqual({ metadata: { name: 'restless-a' } });
    expect(batch.readNamespacedJob).toHaveBeenCalledWith({ name: 'restless-a', namespace: NAMESPACE });

    batch.readNamespacedJob.mockRejectedValueOnce(notFound());

    await expect(client.getJob('restless-b')).resolves.toBeUndefined();
  });

  it('should rethrow any other error when getting a Job', async () => {
    const { batch, client } = stubs();
    batch.readNamespacedJob.mockRejectedValueOnce(forbidden());

    await expect(client.getJob('restless-a')).rejects.toBeInstanceOf(ApiException);
  });

  it('should list Jobs by label selector', async () => {
    const { batch, client } = stubs();

    await expect(client.listJobs('restless/run-id')).resolves.toEqual([{ metadata: { name: 'restless-a' } }]);
    expect(batch.listNamespacedJob).toHaveBeenCalledWith({ namespace: NAMESPACE, labelSelector: 'restless/run-id' });
  });

  it('should delete a Job in the foreground with the grace period, and ignore a Job that is gone', async () => {
    const { batch, client } = stubs();

    await client.deleteJob('restless-a', 60);

    expect(batch.deleteNamespacedJob).toHaveBeenCalledWith({
      name: 'restless-a',
      namespace: NAMESPACE,
      propagationPolicy: 'Foreground',
      gracePeriodSeconds: 60,
    });

    batch.deleteNamespacedJob.mockRejectedValueOnce(notFound());

    await expect(client.deleteJob('restless-a', 60)).resolves.toBeUndefined();

    batch.deleteNamespacedJob.mockRejectedValueOnce(forbidden());

    await expect(client.deleteJob('restless-a', 60)).rejects.toBeInstanceOf(ApiException);
  });

  it('should list pods with their completion index, phase, IP and container exit codes', async () => {
    const { core, client } = stubs();
    core.listNamespacedPod.mockResolvedValueOnce({
      items: [
        {
          metadata: { name: 'restless-a-0-x', creationTimestamp: CREATED, annotations: { 'batch.kubernetes.io/job-completion-index': '0' } },
          spec: { containers: [{ name: 'k6', resources: { limits: { memory: '512Mi' } } }] },
          status: {
            phase: 'Failed',
            podIP: '10.1.2.3',
            containerStatuses: [{ name: 'k6', state: { terminated: { exitCode: 99, reason: 'OOMKilled' } } }],
          },
        },
        {
          metadata: { name: 'restless-a-1-y', annotations: { 'batch.kubernetes.io/job-completion-index': '1' } },
          status: { phase: 'Pending', containerStatuses: [{ name: 'k6', state: { waiting: { reason: 'ImagePullBackOff' } } }] },
        },
        { metadata: {} },
        { metadata: { name: 'bad', annotations: { 'batch.kubernetes.io/job-completion-index': 'abc' } } },
      ],
    });

    await expect(client.listPods('restless/run-id=a')).resolves.toEqual([
      {
        name: 'restless-a-0-x',
        index: 0,
        createdAt: CREATED,
        phase: 'Failed',
        podIP: '10.1.2.3',
        containers: [{ name: 'k6', exitCode: 99, waitingReason: undefined, terminatedReason: 'OOMKilled', memoryLimit: '512Mi' }],
      },
      {
        name: 'restless-a-1-y',
        index: 1,
        createdAt: undefined,
        phase: 'Pending',
        containers: [{ name: 'k6', exitCode: undefined, waitingReason: 'ImagePullBackOff', terminatedReason: undefined, memoryLimit: undefined }],
      },
      { name: '', index: undefined, createdAt: undefined, phase: undefined, containers: [] },
      { name: 'bad', index: undefined, createdAt: undefined, phase: undefined, containers: [] },
    ]);
    expect(core.listNamespacedPod).toHaveBeenCalledWith({ namespace: NAMESPACE, labelSelector: 'restless/run-id=a' });
  });

  it('should list the Services of any namespace with their labels, app name label and a base URL with its port name and number per TCP port, http ports first, without ExternalName ones', async () => {
    const { core, client } = stubs();
    core.listNamespacedService.mockResolvedValueOnce({
      items: [
        {
          metadata: { name: 'main-orders-api', namespace: 'team-a', labels: { 'app.kubernetes.io/name': 'orders-api' } },
          spec: {
            selector: { 'app.kubernetes.io/name': 'orders-api', 'app.kubernetes.io/instance': 'main' },
            ports: [
              { name: 'metrics', port: 9090 },
              { name: 'dns', port: 53, protocol: 'UDP' },
              { name: 'http', port: 80 },
            ],
          },
        },
        { metadata: { name: 'gateway', namespace: 'team-a' }, spec: { ports: [{ port: 443 }, { name: 'https', port: 8443 }] } },
        { metadata: { name: 'outside', namespace: 'team-a' }, spec: { type: 'ExternalName', externalName: 'example.com' } },
        { metadata: { name: 'portless', namespace: 'team-a' }, spec: {} },
      ],
    });

    await expect(client.listServices('team-a')).resolves.toEqual([
      {
        name: 'main-orders-api',
        namespace: 'team-a',
        appName: 'orders-api',
        ports: [
          { baseUrl: 'http://main-orders-api.team-a.svc.cluster.local', name: 'http', number: 80 },
          { baseUrl: 'http://main-orders-api.team-a.svc.cluster.local:9090', name: 'metrics', number: 9090 },
        ],
        selector: { 'app.kubernetes.io/name': 'orders-api', 'app.kubernetes.io/instance': 'main' },
        labels: { 'app.kubernetes.io/name': 'orders-api' },
      },
      {
        name: 'gateway',
        namespace: 'team-a',
        appName: undefined,
        ports: [
          { baseUrl: 'https://gateway.team-a.svc.cluster.local:8443', name: 'https', number: 8443 },
          { baseUrl: 'https://gateway.team-a.svc.cluster.local', name: undefined, number: 443 },
        ],
        selector: {},
        labels: {},
      },
      { name: 'portless', namespace: 'team-a', appName: undefined, ports: [], selector: {}, labels: {} },
    ]);
    expect(core.listNamespacedService).toHaveBeenCalledWith({ namespace: 'team-a' });
  });

  it('should build its API clients from a kubeconfig', () => {
    const kubeConfig = new KubeConfig();
    kubeConfig.loadFromOptions({
      clusters: [{ name: 'c', server: 'https://127.0.0.1:6443' }],
      users: [{ name: 'u' }],
      contexts: [{ name: 'x', cluster: 'c', user: 'u' }],
      currentContext: 'x',
    });

    expect(K8sKubeClient.fromKubeConfig(kubeConfig, NAMESPACE)).toBeInstanceOf(K8sKubeClient);
  });
});

describe('kubeErrorMessage', () => {
  it.each<[string, unknown, string]>([
    ['the Status message of an API error', forbidden(), 'HTTP 403: jobs.batch is forbidden'],
    ['the raw body when it is not JSON', new ApiException(500, 'x', 'upstream down', {}), 'HTTP 500: upstream down'],
    ['only the code when there is no body', new ApiException(401, 'Unauthorized', undefined, {}), 'HTTP 401'],
    ['the message of any other error', new Error('connect ECONNREFUSED'), 'connect ECONNREFUSED'],
    ['at most 200 characters', new Error('x'.repeat(500)), 'x'.repeat(200)],
    ['at most 200 characters of an API error', new ApiException(500, 'x', 'y'.repeat(500), {}), `HTTP 500: ${'y'.repeat(200 - 'HTTP 500: '.length)}`],
  ])('should give %s', (_, err, message) => {
    expect(kubeErrorMessage(err)).toBe(message);
  });
});
