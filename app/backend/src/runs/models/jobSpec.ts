import type { V1ConfigMap, V1Container, V1Job, V1Secret } from '@kubernetes/client-node';
import { BYTES_PER_MB } from '@common/constants';
import type { KubernetesConfig, ResultsConfig } from '@common/appConfig';
import type { RunPlan } from './planning';
import { JOB_NAME_PREFIX, isValidRunId } from './runId';

const RUN_ID_LABEL = 'restless/run-id';
const K6_API_PORT = 6565;
const K6_DASHBOARD_PORT = 5665;
const RESULTS_DIR = '/results';
// The entrypoint reads sources.json.gz from here.
const RUN_DIR = '/restless/run';
const SOURCES_KEY = 'sources.json.gz';
// Keeps finished Jobs (and their pod logs) for an hour; the watcher records the outcome within seconds.
const FINISHED_JOB_TTL_SEC = 3600;

const UPLOAD_TOKEN_KEY = 'token';

const SCENARIOS_DIR = '/work/scenarios';

const jobName = (runId: string): string => `${JOB_NAME_PREFIX}${runId}`;

// A tag such as :master can move, and IfNotPresent would run whatever older build the node cached.
const pullPolicy = (k8s: KubernetesConfig, image: string): 'Always' | 'IfNotPresent' | 'Never' =>
  k8s.imagePullPolicy ?? (image.includes('@sha256:') ? 'IfNotPresent' : 'Always');

const SECURITY = {
  allowPrivilegeEscalation: false,
  capabilities: { drop: ['ALL'] },
  runAsNonRoot: true,
  seccompProfile: { type: 'RuntimeDefault' },
};

/** The runtime first, then each scenario image, all into one emptyDir that the k6 container runs from. */
function scenarioInitContainers(k8s: KubernetesConfig): V1Container[] {
  const images = k8s.scenarioImages ?? [];
  if (images.length === 0) return [];
  const loader = (name: string, image: string, args: string[]): V1Container => ({
    name,
    image,
    imagePullPolicy: pullPolicy(k8s, image),
    command: ['restless-load-scenarios', ...args],
    securityContext: SECURITY,
    resources: k8s.resources,
    volumeMounts: [{ name: 'scenarios', mountPath: SCENARIOS_DIR }],
  });
  return [loader('runtime', k8s.image, ['--runtime', SCENARIOS_DIR]), ...images.map((image, i) => loader(`scenarios-${i}`, image, [SCENARIOS_DIR]))];
}

/** The Job starts suspended: its pods need the upload Secret, which can only be owned by the Job once the Job exists. */
function buildJob(
  plan: RunPlan,
  k8s: KubernetesConfig,
  results: Pick<ResultsConfig, 'backendUrl' | 'maxUploadMb' | 'requestsBudgetMb'>,
  withSources = false
): V1Job {
  const { runId } = plan.run;
  if (!isValidRunId(runId)) throw new Error(`run id "${runId}" is not a valid Job name part`);
  const { authSecret } = plan.environment;
  const labels = { [RUN_ID_LABEL]: runId };
  const inits = scenarioInitContainers(k8s);
  const scenarios = inits.length > 0;
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name: jobName(runId), labels },
    spec: {
      completionMode: 'Indexed',
      suspend: true,
      completions: plan.pods,
      parallelism: plan.pods,
      // A retried pod would send its share of the load a second time.
      backoffLimit: 0,
      activeDeadlineSeconds: plan.deadlineSec,
      ttlSecondsAfterFinished: FINISHED_JOB_TTL_SEC,
      template: {
        // An evicted pod fails the whole run (no retries), and autoscalers do scale nodes down under running Jobs.
        metadata: { labels, annotations: { 'cluster-autoscaler.kubernetes.io/safe-to-evict': 'false' } },
        spec: {
          restartPolicy: 'Never',
          automountServiceAccountToken: false,
          terminationGracePeriodSeconds: k8s.terminationGraceSec,
          ...(k8s.imagePullSecrets && k8s.imagePullSecrets.length > 0 ? { imagePullSecrets: k8s.imagePullSecrets.map((name) => ({ name })) } : {}),
          ...(scenarios ? { initContainers: inits } : {}),
          containers: [
            {
              name: 'k6',
              image: k8s.image,
              imagePullPolicy: pullPolicy(k8s, k8s.image),
              env: [
                ...(scenarios ? [{ name: 'RESTLESS_SCENARIOS_DIR', value: SCENARIOS_DIR }] : []),
                { name: 'RESTLESS_RUN', value: JSON.stringify(plan.run) },
                { name: 'RESTLESS_POD_COUNT', value: String(plan.pods) },
                { name: 'RESTLESS_START_GRACE_SEC', value: String(k8s.startGraceSec) },
                { name: 'RESTLESS_TERMINATION_GRACE_SEC', value: String(k8s.terminationGraceSec) },
                // The k6 entry script accepts only "off" or empty here, so one pod leaves it unset.
                ...(plan.pods > 1 ? [{ name: 'RESTLESS_GOALS', value: 'off' }] : []),
                { name: 'K6_WEB_DASHBOARD_PERIOD', value: '2s' },
                { name: 'RESTLESS_RESULTS_DIR', value: RESULTS_DIR },
                { name: 'RESTLESS_RUN_ID', value: runId },
                { name: 'RESTLESS_BACKEND_URL', value: results.backendUrl },
                // A part is gzipped after it is cut, so its upload stays under the upload limit.
                { name: 'RESTLESS_REQUESTS_PART_BYTES', value: String(results.maxUploadMb * BYTES_PER_MB) },
                // Raw bytes, and gzip makes them smaller, so one pod's stored log never passes the budget.
                { name: 'RESTLESS_REQUESTS_MAX_BYTES', value: String(results.requestsBudgetMb * BYTES_PER_MB) },
                { name: 'RESTLESS_UPLOAD_TOKEN', valueFrom: { secretKeyRef: { name: jobName(runId), key: UPLOAD_TOKEN_KEY } } },
                ...(authSecret ? [{ name: 'RESTLESS_AUTH_TOKEN', valueFrom: { secretKeyRef: authSecret } }] : []),
              ],
              securityContext: SECURITY,
              ports: [
                { name: 'k6-api', containerPort: K6_API_PORT },
                { name: 'k6-dashboard', containerPort: K6_DASHBOARD_PORT },
              ],
              resources: k8s.resources,
              volumeMounts: [
                { name: 'results', mountPath: RESULTS_DIR },
                ...(scenarios ? [{ name: 'scenarios', mountPath: SCENARIOS_DIR }] : []),
                ...(withSources ? [{ name: 'run', mountPath: RUN_DIR, readOnly: true }] : []),
              ],
            },
          ],
          // emptyDir is writable by any UID; the image's /results is not writable by the k6 user outside OpenShift.
          volumes: [
            { name: 'results', emptyDir: {} },
            ...(scenarios ? [{ name: 'scenarios', emptyDir: {} }] : []),
            ...(withSources ? [{ name: 'run', configMap: { name: jobName(runId) } }] : []),
          ],
        },
      },
    },
  };
}

/** Owned by the Job, so Kubernetes deletes it with the Job. */
function buildUploadSecret(job: V1Job, token: string): V1Secret {
  const { name, uid, labels } = job.metadata ?? {};
  if (name === undefined || uid === undefined) throw new Error(`job ${name ?? '?'} has no uid`);
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: { name, labels, ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name, uid }] },
    type: 'Opaque',
    stringData: { [UPLOAD_TOKEN_KEY]: token },
  };
}

/** Owned by the Job like the Secret. The sources are binary (gzip), which only binaryData holds. */
function buildSourcesConfigMap(job: V1Job, gzipped: Buffer): V1ConfigMap {
  const { name, uid, labels } = job.metadata ?? {};
  if (name === undefined || uid === undefined) throw new Error(`job ${name ?? '?'} has no uid`);
  return {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: { name, labels, ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name, uid }] },
    binaryData: { [SOURCES_KEY]: gzipped.toString('base64') },
  };
}

export { RUN_ID_LABEL, jobName, buildJob, buildUploadSecret, buildSourcesConfigMap };
