import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import { context, propagation, trace } from '@opentelemetry/api';
import type * as pinoModule from 'pino';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { startTracing, stopTracing } from '@common/tracing';

const exporters = vi.hoisted(() => [] as { options: unknown }[]);

// The real SDK, with an exporter that drops spans instead of sending them to a collector.
vi.mock('@opentelemetry/exporter-trace-otlp-proto', () => ({
  // eslint-disable-next-line @typescript-eslint/naming-convention -- stands in for the real class
  OTLPTraceExporter: class {
    public constructor(public readonly options: unknown) {
      exporters.push(this);
    }
    // 0 is ExportResultCode.SUCCESS.
    public export(_spans: unknown, done: (result: { code: number }) => void): void {
      done({ code: 0 });
    }
    public async shutdown(): Promise<void> {}
  },
}));

describe('tracing with the real SDK', () => {
  afterEach(async () => {
    await stopTracing();
    trace.disable();
    context.disable();
    propagation.disable();
  });

  it('should add the active span ids to pino log lines', () => {
    startTracing({ isEnabled: true, url: 'http://collector:4318/v1/traces' });

    expect(exporters.at(-1)?.options).toEqual({ url: 'http://collector:4318/v1/traces' });

    // Instrumentations patch modules as node's require loads them, which Vitest's own module loader bypasses.
    const { pino } = createRequire(__filename)('pino') as typeof pinoModule;
    const output = new PassThrough();
    const lines: string[] = [];
    output.on('data', (chunk: Buffer) => lines.push(chunk.toString()));
    const logger = pino(output);

    const ids = trace.getTracer('test').startActiveSpan('work', (span) => {
      logger.info('inside the span');
      span.end();
      return span.spanContext();
    });

    // eslint-disable-next-line @typescript-eslint/naming-convention -- the keys pino writes
    expect(JSON.parse(lines.join(''))).toMatchObject({ msg: 'inside the span', trace_id: ids.traceId, span_id: ids.spanId });
  });
});
