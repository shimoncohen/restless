import {
  ApiException,
  BatchV1Api,
  CoreV1Api,
  type KubeConfig,
  type V1ConfigMap,
  type V1Job,
  type V1Pod,
  type V1Secret,
  type V1Service,
  type V1ServicePort,
} from '@kubernetes/client-node';
import { StatusCodes } from 'http-status-codes';

const MAX_ERROR_MESSAGE_LENGTH = 200;
const COMPLETION_INDEX_ANNOTATION = 'batch.kubernetes.io/job-completion-index';

interface PodContainer {
  name: string;
  exitCode: number | undefined;
  waitingReason: string | undefined;
  terminatedReason: string | undefined;
  /** The container's `resources.limits.memory` from the pod spec, as Kubernetes writes it. */
  memoryLimit: string | undefined;
}

interface JobPod {
  name: string;
  index: number | undefined;
  createdAt: Date | undefined;
  phase: string | undefined;
  podIP?: string;
  containers: PodContainer[];
}

interface ServicePortTarget {
  baseUrl: string;
  name: string | undefined;
  number: number;
}

interface ServiceTarget {
  name: string;
  namespace: string;
  /** The `app.kubernetes.io/name` label, which several releases of one service share. */
  appName: string | undefined;
  /** One per TCP port, ports named http or https first. */
  ports: ServicePortTarget[];
  /** The pod label selector of the Service; empty when it selects no pods. */
  selector: Record<string, string>;
  labels: Record<string, string>;
}

/** The Kubernetes calls the runner makes, all in the run namespace, and the Service listing of discovery. */
interface KubeClient {
  /** Returns the created Job, whose uid its upload Secret refers to. */
  createJob: (job: V1Job) => Promise<V1Job>;
  createSecret: (secret: V1Secret) => Promise<void>;
  createConfigMap: (configMap: V1ConfigMap) => Promise<void>;
  /** Starts the pods of a Job created suspended; a Job that is already gone is not an error. */
  resumeJob: (name: string) => Promise<void>;
  getJob: (name: string) => Promise<V1Job | undefined>;
  listJobs: (labelSelector: string) => Promise<V1Job[]>;
  /** A Job that is already gone is not an error. */
  deleteJob: (name: string, gracePeriodSeconds: number) => Promise<void>;
  listPods: (labelSelector: string) => Promise<JobPod[]>;
  /** ExternalName Services point outside the cluster and are left out. */
  listServices: (namespace: string) => Promise<ServiceTarget[]>;
}

type BatchApi = Pick<BatchV1Api, 'createNamespacedJob' | 'patchNamespacedJob' | 'readNamespacedJob' | 'listNamespacedJob' | 'deleteNamespacedJob'>;
type CoreApi = Pick<CoreV1Api, 'listNamespacedPod' | 'createNamespacedSecret' | 'createNamespacedConfigMap' | 'listNamespacedService'>;

const isNotFound = (err: unknown): boolean => err instanceof ApiException && err.code === (StatusCodes.NOT_FOUND as number);

function toJobPod(pod: V1Pod): JobPod {
  const index = pod.metadata?.annotations?.[COMPLETION_INDEX_ANNOTATION];
  return {
    name: pod.metadata?.name ?? '',
    index: index !== undefined && /^\d+$/.test(index) ? Number(index) : undefined,
    createdAt: pod.metadata?.creationTimestamp,
    phase: pod.status?.phase,
    podIP: pod.status?.podIP,
    containers: (pod.status?.containerStatuses ?? []).map((c) => ({
      name: c.name,
      exitCode: c.state?.terminated?.exitCode,
      waitingReason: c.state?.waiting?.reason,
      terminatedReason: c.state?.terminated?.reason,
      memoryLimit: pod.spec?.containers.find((spec) => spec.name === c.name)?.resources?.limits?.memory,
    })),
  };
}

const HTTPS_PORT = 443;
const APP_NAME_LABEL = 'app.kubernetes.io/name';
const portRank = (p: V1ServicePort): number => (p.name === 'http' || p.name === 'https' ? 0 : 1);

function toServiceTarget(svc: V1Service): ServiceTarget {
  const name = svc.metadata?.name ?? '';
  const namespace = svc.metadata?.namespace ?? '';
  const ports = (svc.spec?.ports ?? [])
    .filter((p) => (p.protocol ?? 'TCP') === 'TCP')
    .sort((a, b) => portRank(a) - portRank(b))
    // The origin drops a default port, so port 80 gives the same base URL as the allowlist's host.
    .map((p) => ({
      baseUrl: new URL(`${p.port === HTTPS_PORT || p.name === 'https' ? 'https' : 'http'}://${name}.${namespace}.svc.cluster.local:${p.port}`).origin,
      name: p.name,
      number: p.port,
    }));
  const labels = svc.metadata?.labels ?? {};
  return { name, namespace, appName: labels[APP_NAME_LABEL], ports, selector: svc.spec?.selector ?? {}, labels };
}

/** ApiException's own message holds the whole response body and headers; this keeps the Kubernetes Status message. */
function kubeErrorMessage(err: unknown): string {
  return describeError(err).slice(0, MAX_ERROR_MESSAGE_LENGTH);
}

function describeError(err: unknown): string {
  if (!(err instanceof ApiException)) return (err as Error).message;
  const body: unknown = err.body;
  let message = typeof body === 'string' ? body : '';
  try {
    message = (JSON.parse(message) as { message?: string }).message ?? message;
  } catch {
    // not JSON: keep the raw body
  }
  return `HTTP ${err.code}${message === '' ? '' : `: ${message}`}`;
}

class K8sKubeClient implements KubeClient {
  public constructor(
    private readonly batch: BatchApi,
    private readonly core: CoreApi,
    private readonly namespace: string
  ) {}

  public static fromKubeConfig(kubeConfig: KubeConfig, namespace: string): K8sKubeClient {
    return new K8sKubeClient(kubeConfig.makeApiClient(BatchV1Api), kubeConfig.makeApiClient(CoreV1Api), namespace);
  }

  public async createJob(job: V1Job): Promise<V1Job> {
    return this.batch.createNamespacedJob({ namespace: this.namespace, body: job });
  }

  public async createSecret(secret: V1Secret): Promise<void> {
    await this.core.createNamespacedSecret({ namespace: this.namespace, body: secret });
  }

  public async createConfigMap(configMap: V1ConfigMap): Promise<void> {
    await this.core.createNamespacedConfigMap({ namespace: this.namespace, body: configMap });
  }

  public async resumeJob(name: string): Promise<void> {
    try {
      // The client sends a JSON Patch, the first patch type it supports.
      await this.batch.patchNamespacedJob({ name, namespace: this.namespace, body: [{ op: 'replace', path: '/spec/suspend', value: false }] });
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  public async getJob(name: string): Promise<V1Job | undefined> {
    try {
      return await this.batch.readNamespacedJob({ name, namespace: this.namespace });
    } catch (err) {
      if (isNotFound(err)) return undefined;
      throw err;
    }
  }

  public async listJobs(labelSelector: string): Promise<V1Job[]> {
    return (await this.batch.listNamespacedJob({ namespace: this.namespace, labelSelector })).items;
  }

  public async deleteJob(name: string, gracePeriodSeconds: number): Promise<void> {
    try {
      // Foreground keeps the Job until its pods are gone, so a listing never shows pods without their Job.
      await this.batch.deleteNamespacedJob({ name, namespace: this.namespace, propagationPolicy: 'Foreground', gracePeriodSeconds });
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  public async listPods(labelSelector: string): Promise<JobPod[]> {
    return (await this.core.listNamespacedPod({ namespace: this.namespace, labelSelector })).items.map(toJobPod);
  }

  public async listServices(namespace: string): Promise<ServiceTarget[]> {
    return (await this.core.listNamespacedService({ namespace })).items.filter((svc) => svc.spec?.type !== 'ExternalName').map(toServiceTarget);
  }
}

export { K8sKubeClient, kubeErrorMessage };
export type { KubeClient, JobPod, PodContainer, ServiceTarget };
