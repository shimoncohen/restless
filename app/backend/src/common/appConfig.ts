import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Ajv } from 'ajv';
import { parse } from 'yaml';

// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- Prisma accepts a type alias as a JSON value, not an interface
type SafetyLimits = {
  errorRate: number;
  p99Ms: number;
};

interface EnvironmentConfig {
  name: string;
  isProd: boolean;
  allowedHosts: string[];
  maxRate?: number;
  authSecret?: { name: string; key: string };
  safety: SafetyLimits;
  scanNamespaces?: string[];
  prometheusUrl?: string;
}

interface KubernetesConfig {
  namespace: string;
  image: string;
  imagePullPolicy?: 'Always' | 'IfNotPresent' | 'Never';
  scenarioImages?: string[];
  imagePullSecrets?: string[];
  resources: { requests: Record<string, string>; limits: Record<string, string> };
  capacityPerPod: number;
  vusPerPod: number;
  memoryPerVuMi: number;
  podBaseMemoryMi: number;
  activeDeadlineMarginSec: number;
  terminationGraceSec: number;
  pollIntervalSec: number;
  sweepIntervalSec: number;
  startGraceSec: number;
}

interface ResultsConfig {
  backendUrl: string;
  maxUploadMb: number;
  uploadGraceSec: number;
  reportRetentionDays: number;
  requestsRetentionDays: number;
  requestsBudgetMb: number;
  serviceMetricsDelaySec?: number;
}

interface DiscoveryConfig {
  scanIntervalSec: number;
  fetchTimeoutSec: number;
  maxSpecMb: number;
}

interface AppConfig {
  scenariosDir: string;
  db: { host: string; port: number; database: string; schema: string; username: string; password: string };
  kubernetes: KubernetesConfig;
  results: ResultsConfig;
  limits: { maxConcurrentRuns: number; maxPodsPerRun: number };
  discovery: DiscoveryConfig;
  environments: EnvironmentConfig[];
}

type FileConfig = Omit<AppConfig, 'db'> & { db: Omit<AppConfig['db'], 'password'> };

const positiveInt = { type: 'integer', minimum: 1 };
const positiveNumber = { type: 'number', exclusiveMinimum: 0 };
const namespace = { type: 'string', maxLength: 63, pattern: '^[a-z0-9]([-a-z0-9]*[a-z0-9])?$' };
const quantity = { type: 'string', pattern: '^[0-9]+(\\.[0-9]+)?(m|Ki|Mi|Gi|k|M|G)?$' };
const quantities = { type: 'object', additionalProperties: quantity };

const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['scenariosDir', 'db', 'kubernetes', 'results', 'limits', 'discovery', 'environments'],
  properties: {
    scenariosDir: { type: 'string', minLength: 1 },
    db: {
      type: 'object',
      additionalProperties: false,
      required: ['host', 'port', 'database', 'schema', 'username'],
      properties: {
        host: { type: 'string', minLength: 1 },
        port: positiveInt,
        database: { type: 'string', minLength: 1 },
        schema: { type: 'string', pattern: '^[a-z_][a-z0-9_]*$' },
        username: { type: 'string', minLength: 1 },
      },
    },
    kubernetes: {
      type: 'object',
      additionalProperties: false,
      required: [
        'namespace',
        'image',
        'resources',
        'capacityPerPod',
        'vusPerPod',
        'memoryPerVuMi',
        'podBaseMemoryMi',
        'activeDeadlineMarginSec',
        'terminationGraceSec',
        'pollIntervalSec',
        'sweepIntervalSec',
        'startGraceSec',
      ],
      properties: {
        namespace,
        image: { type: 'string', minLength: 1 },
        imagePullPolicy: { type: 'string', enum: ['Always', 'IfNotPresent', 'Never'] },
        scenarioImages: { type: 'array', items: { type: 'string', minLength: 1 }, uniqueItems: true },
        imagePullSecrets: { type: 'array', items: { type: 'string', minLength: 1 }, uniqueItems: true },
        resources: {
          type: 'object',
          additionalProperties: false,
          required: ['requests', 'limits'],
          properties: { requests: quantities, limits: quantities },
        },
        capacityPerPod: positiveInt,
        vusPerPod: positiveInt,
        memoryPerVuMi: positiveNumber,
        podBaseMemoryMi: positiveNumber,
        activeDeadlineMarginSec: positiveInt,
        terminationGraceSec: positiveInt,
        pollIntervalSec: positiveInt,
        sweepIntervalSec: positiveInt,
        startGraceSec: positiveInt,
      },
    },
    results: {
      type: 'object',
      additionalProperties: false,
      required: ['backendUrl', 'maxUploadMb', 'uploadGraceSec', 'reportRetentionDays'],
      properties: {
        // Pods append /runs/... to it, so a trailing slash, query or fragment would break their upload URLs; credentials would leak into the Job spec.
        backendUrl: { type: 'string', pattern: '^https?://[^\\s/?#@]+(/[^\\s?#]*[^\\s?#/])?$' },
        // Each file is held in memory and stored as one bytea value.
        maxUploadMb: { ...positiveInt, maximum: 512 },
        uploadGraceSec: positiveInt,
        reportRetentionDays: positiveInt,
        requestsRetentionDays: { ...positiveInt, default: 7 },
        requestsBudgetMb: { ...positiveInt, default: 3072 },
        serviceMetricsDelaySec: { type: 'integer', minimum: 0 },
      },
    },
    limits: {
      type: 'object',
      additionalProperties: false,
      required: ['maxConcurrentRuns', 'maxPodsPerRun'],
      properties: { maxConcurrentRuns: positiveInt, maxPodsPerRun: positiveInt },
    },
    discovery: {
      type: 'object',
      additionalProperties: false,
      required: ['scanIntervalSec', 'fetchTimeoutSec', 'maxSpecMb'],
      properties: {
        scanIntervalSec: { type: 'integer', minimum: 0 },
        fetchTimeoutSec: { ...positiveInt, maximum: 60 },
        maxSpecMb: { ...positiveInt, maximum: 50 },
      },
    },
    environments: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'isProd', 'allowedHosts', 'safety'],
        properties: {
          name: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]*$' },
          isProd: { type: 'boolean' },
          allowedHosts: {
            type: 'array',
            minItems: 1,
            uniqueItems: true,
            items: { type: 'string', pattern: '^(?!-)[a-z0-9-]+(\\.[a-z0-9-]+)*$' },
          },
          maxRate: positiveInt,
          authSecret: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'key'],
            properties: {
              name: { type: 'string', maxLength: 253, pattern: '^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$' },
              key: { type: 'string', maxLength: 253, pattern: '^[-._a-zA-Z0-9]+$' },
            },
          },
          safety: {
            type: 'object',
            additionalProperties: false,
            required: ['errorRate', 'p99Ms'],
            properties: {
              errorRate: { type: 'number', exclusiveMinimum: 0, maximum: 1 },
              p99Ms: { type: 'number', exclusiveMinimum: 0 },
            },
          },
          scanNamespaces: { type: 'array', uniqueItems: true, items: namespace },
          // The API is addressed as <prometheusUrl>/api/v1/..., so a trailing slash, query or fragment would break the path.
          prometheusUrl: { type: 'string', pattern: '^https?://[^\\s/?#@]+(/[^\\s?#]*[^\\s?#/])?$' },
        },
      },
    },
  },
};

const validate = new Ajv({ allErrors: true, useDefaults: true }).compile<FileConfig>(schema);

function loadAppConfig(filePath: string | undefined, env: NodeJS.ProcessEnv): AppConfig {
  if (filePath === undefined || filePath === '') throw new Error('RESTLESS_APP_CONFIG is not set');
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(`cannot read app config ${filePath}: ${(error as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    throw new Error(`invalid YAML in app config ${filePath}: ${(error as Error).message.split('\n')[0] ?? ''}`);
  }
  if (!validate(raw)) {
    const problems = (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message ?? ''}`);
    throw new Error(`invalid app config ${filePath}: ${problems.join('; ')}`);
  }
  const names = raw.environments.map((e) => e.name);
  const duplicate = names.find((n, i) => names.indexOf(n) !== i);
  if (duplicate !== undefined) throw new Error(`invalid app config ${filePath}: environment "${duplicate}" is defined twice`);

  const password = env.RESTLESS_DB_PASSWORD;
  if (password === undefined || password.trim() === '') throw new Error('RESTLESS_DB_PASSWORD is not set');

  // A relative scenariosDir is relative to the config file, so the same file works from any working directory.
  return { ...raw, scenariosDir: resolve(dirname(filePath), raw.scenariosDir), db: { ...raw.db, password } };
}

export { loadAppConfig };
export type { SafetyLimits, EnvironmentConfig, KubernetesConfig, ResultsConfig, DiscoveryConfig, AppConfig };
