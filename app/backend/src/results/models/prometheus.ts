const REQUEST_TIMEOUT_MS = 10_000;
const MS_PER_SECOND_FACTOR = 1000;

type RangeSeries = 'cpu' | 'memory' | 'p95Ms' | 'rate' | 'errors5xx';
type Resource = 'cpu' | 'memory';
type LimitSeries = 'cpuLimit' | 'memoryLimit';
type PodSeries = Resource | LimitSeries;
type SeriesName = RangeSeries | LimitSeries | 'restarts';
type Point = [number, number];

const UNITS: Record<SeriesName, string> = {
  cpu: 'cores',
  memory: 'bytes',
  cpuLimit: 'cores',
  memoryLimit: 'bytes',
  restarts: 'count',
  p95Ms: 'ms',
  rate: 'req/s',
  errors5xx: 'req/s',
};

/** Prometheus names a pod label like its Kubernetes key with every character outside [a-zA-Z0-9_] turned into an underscore. */
const labelName = (key: string): string => key.replace(/[^a-zA-Z0-9_]/g, '_');

const quote = (value: string): string => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

function matchers(namespace: string, selector: Record<string, string>): string {
  return [`namespace=${quote(namespace)}`, ...Object.entries(selector).map(([key, value]) => `${labelName(key)}=${quote(value)}`)].join(',');
}

/**
 * Some scrapes move the pod's namespace to exported_namespace, others keep it in namespace; `exported_namespace=""`
 * stops the second branch matching a moved series. `wrap` exists because a range cannot follow a parenthesised `or`.
 */
function ksm(metric: string, namespace: string, extra = '', wrap: (selector: string) => string = (s) => s): string {
  const ns = quote(namespace);
  return `(${wrap(`${metric}{exported_namespace=${ns}${extra}}`)} or ${wrap(`${metric}{namespace=${ns},exported_namespace=""${extra}}`)})`;
}

function podUsageQueries(m: string): Record<Resource, string> {
  return {
    cpu: `sum by (hostname) (rate(process_cpu_seconds_total{${m}}[1m]))`,
    memory: `sum by (hostname) (process_resident_memory_bytes{${m}})`,
  };
}

/**
 * Limit of each pod that published metrics: the sum over its containers. A pod with a container that has no limit for
 * the resource has no limit, so it is dropped rather than shown with the other containers' share.
 */
function podLimitQueries(namespace: string, m: string): Record<Resource, string> {
  const seen = `label_replace(process_resident_memory_bytes{${m}}, "pod", "$1", "hostname", "(.+)")`;
  const query = (resource: Resource): string => {
    const limit = ksm('kube_pod_container_resource_limits', namespace, `,resource="${resource}"`);
    const info = ksm('kube_pod_container_info', namespace);
    return `sum by (pod) ((max by (pod, container) (${limit}) and on (pod) ${seen}) unless on (pod) (max by (pod, container) (${info}) unless on (pod, container) ${limit}))`;
  };
  return { cpu: query('cpu'), memory: query('memory') };
}

/** Empty unless every pod that published metrics has a limit, so a percent of it never mixes two sets of pods. */
function averageLimitQueries(namespace: string, m: string): Record<Resource, string> {
  const limits = podLimitQueries(namespace, m);
  const pods = `count(count by (hostname) (process_resident_memory_bytes{${m}}))`;
  const query = (resource: Resource): string => `avg(${limits[resource]}) and on () (count(${limits[resource]}) == ${pods})`;
  return { cpu: query('cpu'), memory: query('memory') };
}

function rangeQueries(m: string): Record<RangeSeries, string> {
  const count = `http_request_duration_seconds_count{${m}}`;
  const usage = podUsageQueries(m);
  return {
    cpu: `avg(${usage.cpu})`,
    memory: `avg(${usage.memory})`,
    p95Ms: `histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{${m}}[1m]))) * ${MS_PER_SECOND_FACTOR}`,
    rate: `sum(rate(${count}[1m]))`,
    // A service that never answered with a 5xx has no such series; the second operand makes that a zero rather than a gap.
    errors5xx: `sum(rate(http_request_duration_seconds_count{${m},status_code=~"5.."}[1m])) or (0 * sum(rate(${count}[1m])))`,
  };
}

/**
 * Restarts of the pods that published metrics in the window. kube-state-metrics can be scraped by two jobs, so the
 * same pod and container appear twice; the max by pod and container counts each once.
 */
function restartsQuery(namespace: string, m: string, windowSec: number): string {
  const window = `${Math.max(1, Math.ceil(windowSec))}s`;
  const seen = `label_replace(count_over_time(process_resident_memory_bytes{${m}}[${window}]), "pod", "$1", "hostname", "(.+)")`;
  const restarts = ksm('kube_pod_container_status_restarts_total', namespace, '', (selector) => `increase(${selector}[${window}])`);
  return `sum(max by (pod, container) (${restarts} and on (pod) ${seen}))`;
}

interface PrometheusReply {
  status?: string;
  error?: string;
  data?: { resultType?: string; result?: { metric?: Record<string, string>; values?: [number, string][]; value?: [number, string] }[] };
}

const finite = (raw: string): number | undefined => {
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
};

interface PodPoints {
  pod: string;
  points: Point[];
}

const toPoints = (values: [number, string][] | undefined): Point[] =>
  (values ?? []).flatMap(([t, raw]) => {
    const value = finite(raw);
    return value === undefined ? [] : [[t, value] as Point];
  });

// Prometheus marks a step where nothing was measured as "NaN"; those points are gaps and are dropped.
function matrixPoints(reply: PrometheusReply): Point[] {
  return toPoints(reply.data?.result?.[0]?.values);
}

function matrixPods(reply: PrometheusReply): PodPoints[] {
  return (reply.data?.result ?? []).flatMap((r) => {
    const pod = r.metric?.hostname ?? r.metric?.pod;
    const points = toPoints(r.values);
    return pod === undefined || points.length === 0 ? [] : [{ pod, points }];
  });
}

function vectorValue(reply: PrometheusReply): number | undefined {
  const sample = reply.data?.result?.[0]?.value;
  return sample === undefined ? undefined : finite(sample[1]);
}

class PrometheusError extends Error {}

const MAX_BODY_BYTES = 5_000_000;
// Prometheus refuses a range query of more than 11000 points per series.
const MAX_POINTS = 10_999;
const BASE_STEP_SEC = 30;

/** The 30 s step, or the smallest multiple of it that keeps a long window under the points limit. */
function stepFor(windowSec: number): number {
  return Math.max(1, Math.ceil(windowSec / MAX_POINTS / BASE_STEP_SEC)) * BASE_STEP_SEC;
}

async function readBounded(response: Response): Promise<string> {
  const reader = response.body?.getReader() as ReadableStreamDefaultReader<Uint8Array> | undefined;
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new PrometheusError('Prometheus answer is too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// The messages are fixed: they are stored and shown, and the cause (an address, Prometheus's echo of the query) is not.
class PrometheusClient {
  public constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs = REQUEST_TIMEOUT_MS
  ) {}

  public async queryRange(query: string, startSec: number, endSec: number, stepSec: number): Promise<Point[]> {
    return matrixPoints(await this.get('query_range', { query, start: String(startSec), end: String(endSec), step: String(stepSec) }));
  }

  public async queryRangeByPod(query: string, startSec: number, endSec: number, stepSec: number): Promise<PodPoints[]> {
    return matrixPods(await this.get('query_range', { query, start: String(startSec), end: String(endSec), step: String(stepSec) }));
  }

  public async queryValue(query: string, timeSec: number): Promise<number | undefined> {
    return vectorValue(await this.get('query', { query, time: String(timeSec) }));
  }

  private async get(endpoint: string, params: Record<string, string>): Promise<PrometheusReply> {
    let response: Response;
    let text: string;
    try {
      // POST with a form body: a long query would not fit every proxy's URL limit.
      response = await fetch(`${this.baseUrl}/api/v1/${endpoint}`, {
        method: 'POST',
        body: new URLSearchParams(params),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      text = await readBounded(response);
    } catch (err) {
      if (err instanceof PrometheusError) throw err;
      const timedOut = err instanceof Error && err.name === 'TimeoutError';
      throw new PrometheusError(timedOut ? 'Prometheus timed out' : 'cannot reach Prometheus', { cause: err });
    }
    let reply: PrometheusReply = {};
    try {
      reply = JSON.parse(text) as PrometheusReply;
    } catch {
      // not JSON: the status decides below
    }
    if (!response.ok || reply.status !== 'success') {
      throw new PrometheusError(`Prometheus refused the query: HTTP ${response.status}`, { cause: reply.error });
    }
    return reply;
  }
}

export {
  ksm,
  labelName,
  matchers,
  matrixPods,
  averageLimitQueries,
  podLimitQueries,
  podUsageQueries,
  rangeQueries,
  restartsQuery,
  matrixPoints,
  vectorValue,
  PrometheusClient,
  PrometheusError,
  stepFor,
  UNITS,
};
export type { Point, PodPoints, PodSeries, RangeSeries, Resource, SeriesName };
