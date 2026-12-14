import { StatusCodes } from 'http-status-codes';
import type { AppConfig, EnvironmentConfig } from '@common/appConfig';
import { BYTES_PER_MB } from '@common/constants';
import { HttpStatusError } from '@common/errors';
import type { Goals, K6Options, RunConfig, RunItemConfig, ScenarioSource } from '@src/scenarios/scenarioSource';
import { isValidRunId, MAX_RUN_ID_LENGTH } from './runId';

interface RunRequest {
  environment: string;
  items: RunItemConfig[];
  overall?: Goals;
  targets: Record<string, string>;
  startedBy: string;
  confirmEnvironment?: string;
}

interface RunPlan {
  run: RunConfig;
  environment: EnvironmentConfig;
  startedBy: string;
  peakRate: number;
  pods: number;
  deadlineSec: number;
  lockKeys: string[];
}

/** Items start together, so the peak is the sum of each item's highest rate. */
function peakRate(options: K6Options): number {
  return Object.values(options.scenarios).reduce(
    (sum, s) => sum + Math.max(s.rate ?? 0, s.startRate ?? 0, ...(s.stages ?? []).map((stage) => stage.target)),
    0
  );
}

function preAllocatedVus(options: K6Options): number {
  return Object.values(options.scenarios).reduce((sum, s) => sum + (s.preAllocatedVUs ?? 0), 0);
}

function podCount(peak: number, vus: number, capacityPerPod: number, vusPerPod: number): number {
  return Math.max(1, Math.ceil(peak / capacityPerPod), Math.ceil(vus / vusPerPod));
}

/* eslint-disable @typescript-eslint/naming-convention -- Kubernetes quantity suffixes and their sizes */
const QUANTITY_BYTES: Record<string, number> = { '': 1, m: 0.001, k: 1e3, M: 1e6, G: 1e9, Ki: 1_024, Mi: 1_048_576, Gi: 1_073_741_824 };
/* eslint-enable @typescript-eslint/naming-convention */
// Leaves a tenth of the limit for the heap k6 holds beyond the VUs.
const MEMORY_USABLE = 0.9;

function quantityMi(quantity: string): number {
  const [, amount, unit] = /^([0-9.]+)(\D*)$/.exec(quantity) as RegExpExecArray;
  return (Number(amount) * (QUANTITY_BYTES[unit as string] as number)) / BYTES_PER_MB;
}

function vusFit(config: AppConfig['kubernetes'], memoryPerVuMi = config.memoryPerVuMi): number {
  const limit = config.resources.limits['memory'];
  if (limit === undefined) return config.vusPerPod;
  const limitMi = quantityMi(limit);
  return Math.max(1, Math.floor((limitMi * MEMORY_USABLE - config.podBaseMemoryMi) / memoryPerVuMi));
}

const K6_DEFAULT_TIMEOUT_SEC = 60;
const K6_DEFAULT_GRACEFUL_STOP_SEC = 30;

function seconds(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const match = /^(\d+)s$/.exec(value);
  if (!match) throw new Error(`${name} "${value}" is not a whole number of seconds`);
  return Number(match[1]);
}

/** k6 runs setup, the load, the graceful stop and teardown in turn; the margin covers pod start and the results upload. */
function deadlineSec(options: K6Options, durationSec: number, marginSec: number): number {
  const gracefulStop = Math.max(
    ...Object.values(options.scenarios).map((s) => seconds('gracefulStop', s.gracefulStop, K6_DEFAULT_GRACEFUL_STOP_SEC))
  );
  return (
    seconds('setupTimeout', options.setupTimeout, K6_DEFAULT_TIMEOUT_SEC) +
    durationSec +
    gracefulStop +
    seconds('teardownTimeout', options.teardownTimeout, K6_DEFAULT_TIMEOUT_SEC) +
    marginSec
  );
}

const lockKey = (url: URL): string => url.hostname;

const refuse = (message: string): HttpStatusError => new HttpStatusError(StatusCodes.BAD_REQUEST, message);

function assertAllowedHost(environment: EnvironmentConfig, name: string, url: URL): void {
  if (!environment.allowedHosts.includes(url.hostname)) {
    throw refuse(`target host "${url.hostname}" of ${name} is not allowed in ${environment.name}`);
  }
}

function parseTarget(name: string, raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw refuse(`target URL of ${name} is not valid`);
  }
  if (url.username !== '' || url.password !== '') throw refuse(`target URL of ${name} must not contain credentials`);
  // The URL parser reads a backslash as a slash, but other clients treat it as part of the userinfo or host.
  if (raw.includes('\\')) throw refuse(`target URL of ${name} must not contain a backslash`);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw refuse(`target URL of ${name} must use http or https`);
  // Tokens come from the environment's Secret and context.js builds baseUrl + path, so a query or fragment would break the URL.
  if (url.search !== '' || url.hash !== '' || raw.includes('?') || raw.includes('#')) {
    throw refuse(`target for "${name}" must not have a query or fragment`);
  }
  return url;
}

/** The caller generates the run id (a lowercase UUID); it becomes the Job name. */
function planRun(request: RunRequest, runId: string, config: AppConfig, scenarios: ScenarioSource): RunPlan {
  if (!isValidRunId(runId)) throw refuse(`run id must be a lowercase DNS label of at most ${MAX_RUN_ID_LENGTH} characters`);
  const environment = config.environments.find((e) => e.name === request.environment);
  if (!environment) throw refuse(`unknown environment "${request.environment}"`);

  const used = [...new Set(request.items.map((item) => item.scenario))];
  // A source is read once, not loaded, so its host takes the allowed-host check but no lock.
  const sourceApis = used.flatMap((name) => Object.values(scenarios.sourcesOf(name)).map((source) => source.api));
  const parsed = Object.fromEntries(
    [...used, ...sourceApis]
      .filter((name) => Object.hasOwn(request.targets, name))
      .map((name) => [name, parseTarget(name, request.targets[name] as string)])
  );
  const run: RunConfig = {
    runId,
    items: request.items,
    overall: request.overall,
    targets: Object.fromEntries(Object.entries(parsed).map(([name, url]) => [name, url.href])),
    safety: environment.safety,
  };

  let options: K6Options;
  try {
    // The pods' longest timeouts, the ones a multi-pod run waits for, so the deadline is an upper bound.
    options = scenarios.buildOptions(run, { startGraceSec: config.kubernetes.startGraceSec });
  } catch (err) {
    throw refuse((err as Error).message);
  }

  for (const [name, url] of Object.entries(parsed)) assertAllowedHost(environment, name, url);

  const peak = peakRate(options);
  if (environment.maxRate !== undefined && peak > environment.maxRate)
    throw refuse(`peak rate ${peak} req/s is over the ${environment.name} limit of ${environment.maxRate} req/s`);

  if (environment.isProd && request.confirmEnvironment !== environment.name) {
    throw refuse(`${environment.name} is production: set confirmEnvironment to "${environment.name}"`);
  }

  const memoryPerVuMi = Math.max(...used.map((name) => scenarios.memoryPerVuMiOf(name) ?? config.kubernetes.memoryPerVuMi));
  const perPod = Math.min(config.kubernetes.vusPerPod, vusFit(config.kubernetes, memoryPerVuMi));
  const pods = podCount(peak, preAllocatedVus(options), config.kubernetes.capacityPerPod, perPod);
  if (pods > config.limits.maxPodsPerRun) throw refuse(`the run needs ${pods} pods, over the limit of ${config.limits.maxPodsPerRun}`);

  return {
    run: { ...run, pods, maxVusPerPod: perPod },
    environment,
    startedBy: request.startedBy,
    peakRate: peak,
    pods,
    deadlineSec: deadlineSec(options, Math.max(...request.items.map((item) => item.durationSec)), config.kubernetes.activeDeadlineMarginSec),
    lockKeys: [...new Set(used.filter((name) => Object.hasOwn(parsed, name)).map((name) => lockKey(parsed[name] as URL)))].sort(),
  };
}

export { peakRate, podCount, vusFit, quantityMi, preAllocatedVus, deadlineSec, lockKey, planRun, parseTarget, assertAllowedHost };
export type { RunRequest, RunPlan };
