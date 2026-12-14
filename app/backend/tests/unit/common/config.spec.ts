import { execFileSync } from 'node:child_process';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as configModule from '@common/config';

const loadInChild = (env: Record<string, string>): unknown =>
  JSON.parse(
    execFileSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(require("config")))'], { env: { ...process.env, ...env } }).toString()
  );

describe('getConfig', () => {
  let getConfig: typeof configModule.getConfig;
  let initConfig: typeof configModule.initConfig;

  beforeEach(async () => {
    vi.resetModules();
    ({ getConfig, initConfig } = await import('@common/config.js'));
  });

  it('should refuse before initConfig ran', () => {
    expect(() => getConfig()).toThrow('config not initialized');
  });

  it('should load and validate the config files', () => {
    initConfig();

    expect(getConfig().server.port).toBe(8080);
    expect(getConfig().telemetry.tracing.isEnabled).toBe(false);
    expect(getConfig().openapiConfig.basePath).toBe('/docs');
  });

  it('should refuse settings that do not match the schema, naming each problem', () => {
    const settings = loadInChild({}) as { server: { port: unknown }; telemetry: { logger: { level: string } } };
    settings.server.port = 0;
    settings.telemetry.logger.level = 'loud';

    expect(() => initConfig(settings)).toThrow('/server/port must be >= 1');
    expect(() => initConfig(settings)).toThrow('/telemetry/logger/level must be equal to one of the allowed values');
    expect(() => initConfig({ ...settings, extra: true })).toThrow('must NOT have additional properties');
  });

  it('should take the server port, log level and tracing settings from the environment, typed', () => {
    /* eslint-disable @typescript-eslint/naming-convention -- environment variable names */
    const settings = loadInChild({
      SERVER_PORT: '9090',
      LOG_LEVEL: 'debug',
      TELEMETRY_TRACING_ENABLED: 'true',
      TELEMETRY_TRACING_URL: 'http://collector:4318/v1/traces',
    });
    /* eslint-enable @typescript-eslint/naming-convention */

    expect(settings).toMatchObject({
      server: { port: 9090 },
      telemetry: { logger: { level: 'debug' }, tracing: { isEnabled: true, url: 'http://collector:4318/v1/traces' } },
    });
  });
});
