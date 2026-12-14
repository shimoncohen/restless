import { describe, it, expect, vi, beforeEach } from 'vitest';

const sdk = vi.hoisted(() => ({
  options: undefined as Record<string, unknown> | undefined,
  start: vi.fn(),
  shutdown: vi.fn(async () => Promise.resolve()),
}));

vi.mock('@opentelemetry/sdk-node', () => ({
  // eslint-disable-next-line @typescript-eslint/naming-convention -- stands in for the real class
  NodeSDK: class {
    public start = sdk.start;
    public shutdown = sdk.shutdown;

    public constructor(options: Record<string, unknown>) {
      sdk.options = options;
    }
  },
}));

vi.mock('@opentelemetry/auto-instrumentations-node', () => ({
  getNodeAutoInstrumentations: (configMap: unknown): unknown => configMap,
}));

vi.mock('@opentelemetry/exporter-trace-otlp-proto', () => ({
  // eslint-disable-next-line @typescript-eslint/naming-convention -- stands in for the real class
  OTLPTraceExporter: class {
    public constructor(public readonly options: unknown) {}
  },
}));

interface HttpHooks {
  ignoreIncomingRequestHook: (request: { url?: string }) => boolean;
  ignoreOutgoingRequestHook: (request: { path?: unknown }) => boolean;
}

describe('tracing', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    sdk.options = undefined;
  });

  it('should start nothing when tracing is disabled, and stop without error', async () => {
    const { startTracing, stopTracing } = await import('@common/tracing.js');

    startTracing({ isEnabled: false });

    expect(sdk.options).toBeUndefined();
    await expect(stopTracing()).resolves.toBeUndefined();
    expect(sdk.shutdown).not.toHaveBeenCalled();
  });

  it('should start the SDK without log export, skip docs and metrics routes, and shut it down on stop', async () => {
    const { startTracing, stopTracing } = await import('@common/tracing.js');

    startTracing({ isEnabled: true, url: 'http://collector:4318/v1/traces' });

    expect(sdk.start).toHaveBeenCalledOnce();
    expect(sdk.options?.logRecordProcessors).toEqual([]);

    const hooks = (sdk.options?.instrumentations as Record<string, unknown>)['@opentelemetry/instrumentation-http'] as HttpHooks;

    expect(hooks.ignoreIncomingRequestHook({ url: '/docs/api' })).toBe(true);
    expect(hooks.ignoreIncomingRequestHook({ url: '/runs' })).toBe(false);
    expect(hooks.ignoreIncomingRequestHook({})).toBe(false);
    expect(hooks.ignoreOutgoingRequestHook({ path: '/v1/metrics' })).toBe(true);
    expect(hooks.ignoreOutgoingRequestHook({ path: '/other' })).toBe(false);
    expect(hooks.ignoreOutgoingRequestHook({})).toBe(false);

    await stopTracing();

    expect(sdk.shutdown).toHaveBeenCalledOnce();
  });
});
