import { randomUUID } from 'node:crypto';
import { ApiException, type V1ConfigMap, type V1Job, type V1Secret } from '@kubernetes/client-node';
import type { JobPod, KubeClient, PodContainer, ServiceTarget } from '@src/kube/kubeClient';
import { RUN_ID_LABEL } from '@src/runs/models/jobSpec';

interface LabelledPod extends JobPod {
  labels: Record<string, string>;
}

const SELECTOR_TERM = /^([\w./-]+)(?:=([\w./-]*))?$/;

// shortcut: only comma-separated "key" and "key=value" terms, the forms the runner sends; add set-based ones if it uses them.
const parseSelector = (selector: string): [string, string | undefined][] =>
  selector.split(',').map((term) => {
    const parsed = SELECTOR_TERM.exec(term);
    if (!parsed) throw new Error(`unsupported label selector "${selector}"`);
    return [parsed[1] ?? '', parsed[2]];
  });

const selectorMatcher = (selector: string): ((labels: Record<string, string> | undefined) => boolean) => {
  const terms = parseSelector(selector);
  return (labels) => terms.every(([key, value]) => (value === undefined ? labels?.[key] !== undefined : labels?.[key] === value));
};

const CONFLICT = 409;
const FORBIDDEN = 403;

const jobPod = (runId: string, index: number, phase: string, k6: Partial<PodContainer> = {}, createdAt?: Date): LabelledPod => ({
  name: `restless-${runId}-${index}`,
  index,
  phase,
  createdAt,
  labels: { [RUN_ID_LABEL]: runId },
  containers: [{ name: 'k6', exitCode: undefined, waitingReason: undefined, terminatedReason: undefined, memoryLimit: undefined, ...k6 }],
});

class FakeKubeClient implements KubeClient {
  public readonly jobs = new Map<string, V1Job>();
  public readonly secrets = new Map<string, V1Secret>();
  public readonly configMaps = new Map<string, V1ConfigMap>();
  public readonly pods: LabelledPod[] = [];
  public readonly deleted: { name: string; gracePeriodSeconds: number }[] = [];
  /** By namespace; a namespace in `forbidden` fails like a missing RBAC rule. */
  public readonly services = new Map<string, ServiceTarget[]>();
  public readonly forbidden = new Set<string>();
  public createError: Error | undefined;

  public async createJob(job: V1Job): Promise<V1Job> {
    if (this.createError) throw this.createError;
    const name = job.metadata?.name ?? '';
    if (this.jobs.has(name))
      throw new ApiException(CONFLICT, 'Conflict', `{"kind":"Status","message":"jobs.batch \\"${name}\\" already exists"}`, {});
    const created = { ...structuredClone(job), metadata: { ...job.metadata, uid: randomUUID() } };
    this.jobs.set(name, created);
    return Promise.resolve(structuredClone(created));
  }

  public async createSecret(secret: V1Secret): Promise<void> {
    this.secrets.set(secret.metadata?.name ?? '', structuredClone(secret));
    return Promise.resolve();
  }

  public async createConfigMap(configMap: V1ConfigMap): Promise<void> {
    this.configMaps.set(configMap.metadata?.name ?? '', structuredClone(configMap));
    return Promise.resolve();
  }

  public async resumeJob(name: string): Promise<void> {
    const spec = this.jobs.get(name)?.spec;
    if (spec) spec.suspend = false;
    return Promise.resolve();
  }

  public async getJob(name: string): Promise<V1Job | undefined> {
    return Promise.resolve(structuredClone(this.jobs.get(name)));
  }

  public async listJobs(labelSelector: string): Promise<V1Job[]> {
    const matches = selectorMatcher(labelSelector);
    return Promise.resolve([...this.jobs.values()].filter((job) => matches(job.metadata?.labels)).map((job) => structuredClone(job)));
  }

  /** Like a foreground delete once it completes: the Job's pods are gone with it. */
  public async deleteJob(name: string, gracePeriodSeconds: number): Promise<void> {
    const runId = this.jobs.get(name)?.metadata?.labels?.[RUN_ID_LABEL];
    if (this.jobs.delete(name)) {
      this.deleted.push({ name, gracePeriodSeconds });
      this.pods.splice(0, this.pods.length, ...this.pods.filter((pod) => pod.labels[RUN_ID_LABEL] !== runId));
    }
    return Promise.resolve();
  }

  public async listPods(labelSelector: string): Promise<JobPod[]> {
    const matches = selectorMatcher(labelSelector);
    return Promise.resolve(this.pods.filter((pod) => matches(pod.labels)).map(({ labels: _, ...pod }) => structuredClone(pod)));
  }

  public async listServices(namespace: string): Promise<ServiceTarget[]> {
    if (this.forbidden.has(namespace))
      throw new ApiException(FORBIDDEN, 'Forbidden', `{"kind":"Status","message":"services is forbidden in namespace \\"${namespace}\\""}`, {});
    return Promise.resolve(structuredClone(this.services.get(namespace) ?? []));
  }
}

export { FakeKubeClient, jobPod };
