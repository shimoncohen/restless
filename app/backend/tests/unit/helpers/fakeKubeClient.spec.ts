import { ApiException, type V1Job } from '@kubernetes/client-node';
import { describe, it, expect } from 'vitest';
import { FakeKubeClient, jobPod } from '@tests/helpers/fakeKubeClient';

const job = (name: string, labels: Record<string, string> = {}): V1Job => ({ metadata: { name, labels } });

describe('FakeKubeClient', () => {
  it('should throw a 409 ApiException for a duplicate Job name', async () => {
    const kube = new FakeKubeClient();
    await kube.createJob(job('a'));

    await expect(kube.createJob(job('a'))).rejects.toSatisfy((err: unknown) => err instanceof ApiException && err.code === 409);
  });

  it('should give a created Job a uid, store its Secrets and resume it', async () => {
    const kube = new FakeKubeClient();
    const created = await kube.createJob({ metadata: { name: 'a' }, spec: { suspend: true, template: {} } });
    await kube.createSecret({ metadata: { name: 'a' }, stringData: { token: 't' } });
    await kube.resumeJob('a');

    expect(created.metadata?.uid).toMatch(/^[0-9a-f-]{36}$/);
    expect(kube.secrets.get('a')?.stringData).toEqual({ token: 't' });
    expect(kube.jobs.get('a')?.spec?.suspend).toBe(false);
  });

  it('should ignore resuming a Job that is gone', async () => {
    await expect(new FakeKubeClient().resumeJob('a')).resolves.toBeUndefined();
  });

  it('should return clones from reads, so callers cannot change the stored Job', async () => {
    const kube = new FakeKubeClient();
    await kube.createJob(job('a', { x: '1' }));

    const read = await kube.getJob('a');
    read!.metadata!.name = 'changed';
    (await kube.listJobs('x=1'))[0]!.metadata!.name = 'changed';

    expect(kube.jobs.get('a')?.metadata?.name).toBe('a');
  });

  it('should record a delete only for a Job that existed', async () => {
    const kube = new FakeKubeClient();
    await kube.createJob(job('a'));

    await kube.deleteJob('missing', 0);
    await kube.deleteJob('a', 5);

    expect(kube.deleted).toEqual([{ name: 'a', gracePeriodSeconds: 5 }]);
    expect(kube.jobs.size).toBe(0);
  });

  it("should remove a deleted Job's pods with it", async () => {
    const kube = new FakeKubeClient();
    await kube.createJob(job('restless-a', { 'restless/run-id': 'a' }));
    kube.pods.push(jobPod('a', 0, 'Running'), jobPod('b', 0, 'Running'));

    await kube.deleteJob('restless-a', 60);

    expect(kube.pods.map((p) => p.name)).toEqual(['restless-b-0']);
  });

  it('should match comma-separated key=value selectors and a bare key', async () => {
    const kube = new FakeKubeClient();
    await kube.createJob(job('a', { x: '1', y: '2' }));
    await kube.createJob(job('b', { x: '1' }));

    const names = async (selector: string): Promise<(string | undefined)[]> => (await kube.listJobs(selector)).map((j) => j.metadata?.name);

    await expect(names('x=1')).resolves.toEqual(['a', 'b']);
    await expect(names('x=1,y=2')).resolves.toEqual(['a']);
    await expect(names('y')).resolves.toEqual(['a']);
    await expect(names('x=2')).resolves.toEqual([]);
  });

  it('should list the Services set per namespace, and fail with a 403 in a forbidden namespace', async () => {
    const kube = new FakeKubeClient();
    kube.services.set('team-a', [
      {
        name: 'a',
        namespace: 'team-a',
        appName: undefined,
        ports: [{ baseUrl: 'http://127.0.0.1:1', name: undefined, number: 1 }],
        selector: {},
        labels: {},
      },
    ]);
    kube.forbidden.add('team-b');

    await expect(kube.listServices('team-a')).resolves.toEqual([
      {
        name: 'a',
        namespace: 'team-a',
        appName: undefined,
        ports: [{ baseUrl: 'http://127.0.0.1:1', name: undefined, number: 1 }],
        selector: {},
        labels: {},
      },
    ]);
    await expect(kube.listServices('other')).resolves.toEqual([]);
    await expect(kube.listServices('team-b')).rejects.toSatisfy((err: unknown) => err instanceof ApiException && err.code === 403);
  });

  it.each(['x!=1', 'x in (1,2)', '!x', 'x=1,', ''])('should throw on the selector %j it cannot parse', async (selector) => {
    const kube = new FakeKubeClient();

    await expect(kube.listJobs(selector)).rejects.toThrow('unsupported label selector');
    await expect(kube.listPods(selector)).rejects.toThrow('unsupported label selector');
  });
});
