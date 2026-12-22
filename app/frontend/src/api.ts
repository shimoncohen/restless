import type { components } from '../../backend/src/openapi';

type Schemas = components['schemas'];
export type Run = Schemas['run'];
export type RunItem = Schemas['runItem'];
export type RunRequest = Schemas['runRequest'];
export type RunState = Schemas['runState'];
export type Goals = Schemas['goals'];
export type GoalName = keyof Goals;
export type Scenario = Schemas['scenario'];
export type ScenarioRepo = Schemas['scenarioRepo'];
export type SourceItem = Schemas['sourceItem'];
export type ScenarioTargets = Schemas['scenarioTargets'];
export type Environment = Schemas['environment'];
export type RunResults = Schemas['runResults'];
export type RunResult = Schemas['result'];
export type RequestsExport = NonNullable<RunResults['requests']>;
export type Sampler = Schemas['samplerResult'];
export type TargetMetrics = Schemas['targetServiceMetrics'];
export type Timeseries = Schemas['runTimeseries'];
export type LiveWindow = Schemas['liveWindow'];
export type Series = Timeseries['series'][number];
export type Api = Schemas['api'];
export type ApiDetail = Schemas['apiDetail'];
export type ApiRequest = Schemas['apiRequest'];
export type ScanResult = Schemas['scanResult'];
export type CoverageStatus = Schemas['coverageStatus'];

export interface RunQuery {
  environment?: string;
  state?: string;
  cleanup?: string;
  limit?: number;
  offset?: number;
}

export class ApiError extends Error {
  public constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
  }
}

const TIMESERIES_PAGE = 20000;

type Fetch = (path: string, init?: RequestInit) => Promise<Response>;

export function createApi(fetchFn: Fetch = (path, init) => fetch(path, init)) {
  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetchFn(path, init);
    const text = await response.text();
    const body: unknown = text === '' ? undefined : JSON.parse(text);
    if (!response.ok) {
      const message = (body as { message?: string } | undefined)?.message;
      throw new ApiError(response.status, message ?? `Request failed with status ${response.status}`);
    }
    return body as T;
  }

  const post = <T>(path: string, body?: unknown): Promise<T> =>
    request<T>(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const apisPath = (environment: string): string => `/environments/${encodeURIComponent(environment)}/apis`;

  return {
    environments: () => request<Environment[]>('/environments'),
    listApis: (environment: string) => request<Api[]>(apisPath(environment)),
    getApi: (environment: string, name: string) => request<ApiDetail>(`${apisPath(environment)}/${encodeURIComponent(name)}`),
    addApi: (environment: string, body: ApiRequest) => post<ApiDetail>(apisPath(environment), body),
    deleteApi: (environment: string, name: string) => request<void>(`${apisPath(environment)}/${encodeURIComponent(name)}`, { method: 'DELETE' }),
    scan: (environment: string) => post<ScanResult>(`/environments/${encodeURIComponent(environment)}/scan`),
    scenarios: () => request<Scenario[]>('/scenarios'),
    repos: () => request<ScenarioRepo[]>('/repos'),
    sourceItems: (environment: string, scenario: string, source: string, target: string) =>
      request<SourceItem[]>(
        `/environments/${encodeURIComponent(environment)}/scenarios/${encodeURIComponent(scenario)}/sources/${encodeURIComponent(source)}?target=${encodeURIComponent(target)}`
      ),
    scenarioTargets: (environment: string, scenario: string) =>
      request<ScenarioTargets>(`/environments/${encodeURIComponent(environment)}/scenarios/${encodeURIComponent(scenario)}/targets`),
    profiles: () => request<{ name: string }[]>('/profiles'),
    listRuns: (query: RunQuery = {}) => {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== '') params.set(key, String(value));
      }
      return request<{ items: Run[]; total: number }>(`/runs?${params.toString()}`);
    },
    getRun: (id: string) => request<Run>(`/runs/${id}`),
    createRun: (body: RunRequest) => post<Run>('/runs', body),
    stopRun: (id: string) => post<Run>(`/runs/${id}/stop`),
    restartRun: (id: string, rates: number[], confirmEnvironment?: string) =>
      post<Run>(`/runs/${id}/restart`, { rates, ...(confirmEnvironment ? { confirmEnvironment } : {}) }),
    results: (id: string) => request<RunResults>(`/runs/${id}/results`),
    requestsUrl: (id: string) => `/runs/${id}/requests`,
    retryServiceMetrics: (id: string) => post<TargetMetrics[]>(`/runs/${id}/service-metrics/retry`),
    /** Reads every page, so a long run's series is complete. */
    async timeseries(id: string): Promise<Timeseries> {
      const byItem = new Map<number | null, Series>();
      let offset = 0;
      let first: Timeseries | undefined;
      for (;;) {
        const page = await request<Timeseries>(`/runs/${id}/timeseries?limit=${TIMESERIES_PAGE}&offset=${offset}`);
        first ??= page;
        let count = 0;
        for (const series of page.series) {
          const known = byItem.get(series.item);
          if (known) known.points.push(...series.points);
          else byItem.set(series.item, { item: series.item, points: [...series.points] });
          count += series.points.length;
        }
        offset += count;
        if (count === 0 || offset >= page.total) break;
      }
      return { bucketSec: first.bucketSec, total: first.total, series: [...byItem.values()] };
    },
  };
}

export const api = createApi();
