import nodeConfig from 'config';
import { Ajv } from 'ajv';

type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

interface Settings {
  openapiConfig: { filePath: string; basePath: string; rawPath: string; uiPath: string };
  telemetry: {
    tracing: { isEnabled: boolean; url?: string };
    logger: { level: LogLevel };
  };
  server: {
    port: number;
    request: { payload: { limit: string } };
    response: { compression: { enabled: boolean; options: Record<string, unknown> | null } };
  };
}

type ConfigType = Readonly<Settings>;

const object = (properties: Record<string, object>, optional: string[] = []): object => ({
  type: 'object',
  additionalProperties: false,
  required: Object.keys(properties).filter((key) => !optional.includes(key)),
  properties,
});

const schema = object({
  openapiConfig: object({
    filePath: { type: 'string' },
    basePath: { type: 'string' },
    rawPath: { type: 'string' },
    uiPath: { type: 'string' },
  }),
  telemetry: object({
    tracing: object({ isEnabled: { type: 'boolean' }, url: { type: 'string', pattern: '^https?://' } }, ['url']),
    logger: object({ level: { enum: ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] } }),
  }),
  server: object({
    port: { type: 'integer', minimum: 1, maximum: 65535 },
    request: object({ payload: object({ limit: { type: 'string' } }) }),
    response: object({ compression: object({ enabled: { type: 'boolean' }, options: { type: ['object', 'null'] } }) }),
  }),
});

const validate = new Ajv({ allErrors: true }).compile<Settings>(schema);

let configInstance: ConfigType | undefined;

// Call only from instrumentation.mts, or from tests.
function initConfig(settings: unknown = nodeConfig.util.toObject(nodeConfig)): void {
  if (!validate(settings)) {
    const problems = (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message ?? ''}`);
    throw new Error(`invalid config: ${problems.join('; ')}`);
  }
  configInstance = settings;
}

function getConfig(): ConfigType {
  if (!configInstance) {
    throw new Error('config not initialized');
  }
  return configInstance;
}

export { getConfig, initConfig };
export type { ConfigType };
