import path from 'node:path';
import { gzipSync } from 'node:zlib';
import type { Logger } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { loadAppConfig } from '@common/appConfig';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import { ResultsReader } from '@src/results/models/resultsReader';
import type { ServiceMetrics } from '@src/results/models/serviceMetrics';
import type { ScenarioSource } from '@src/scenarios/scenarioSource';

const config = loadAppConfig(path.resolve('tests/fixtures/app.test.yaml'), process.env);

const summary = (valid: number): Buffer =>
  gzipSync(
    JSON.stringify({
      restless: {
        samplers: {
          item0: {
            scenario: 'deliveries',
            discovery: { probes: 100, valid: 34, misses: 60, errors: 6 },
            requested: { valid: 70, explore: 20, miss: 10 },
            counts: { valid, explore: 0, miss: 0 },
          },
        },
      },
    })
  );

function build(scenario: string, files: { pod: number; gzip: Buffer }[], rows: unknown[] = [], peaks: unknown[] = []) {
  const findMany = vi.fn().mockResolvedValue(files);
  const warn = vi.fn();
  const prisma = {
    run: {
      findUnique: vi.fn().mockResolvedValue({
        id: 'r1',
        verdict: 'passed',
        incomplete: false,
        requestsRefused: 0,
        endedAt: null,
        teardownStatus: null,
        teardownMessage: null,
        targets: {},
        items: [{ scenario }],
        results: rows,
      }),
    },
    runArtifact: { findMany },
    runPod: { findMany: vi.fn().mockResolvedValue([]) },
    runTimeseries: { groupBy: vi.fn().mockResolvedValue(peaks) },
  };
  const scenarios = { hasSampler: (name: string) => name === 'deliveries', manifests: [] } as unknown as ScenarioSource;
  const reader = new ResultsReader({ warn } as unknown as Logger, prisma as unknown as PrismaClient, config, scenarios, {
    view: vi.fn().mockResolvedValue([]),
  } as unknown as ServiceMetrics);
  return { reader, findMany, warn };
}

describe('ResultsReader peakRate', () => {
  it('should give each row the highest bucket rate of its series, null without a series', async () => {
    const { reader } = build(
      'httpbin',
      [],
      [{ item: 0 }, { item: 1 }, { item: null }],
      [
        // eslint-disable-next-line @typescript-eslint/naming-convention -- Prisma names its aggregates with a leading underscore
        { item: 0, _max: { rate: 1.6 } },
        // eslint-disable-next-line @typescript-eslint/naming-convention -- Prisma names its aggregates with a leading underscore
        { item: null, _max: { rate: 2.4 } },
      ]
    );

    const { results } = await reader.results('r1');

    expect(results.map((r) => r.peakRate)).toEqual([1.6, null, 2.4]);
  });
});

describe('ResultsReader samplers', () => {
  it('should read the pods summaries and merge them for a run with a sampler scenario', async () => {
    const { reader } = build('deliveries', [
      { pod: 0, gzip: summary(10) },
      { pod: 1, gzip: summary(5) },
    ]);

    const { samplers } = await reader.results('r1');

    expect(samplers).toHaveLength(1);
    expect(samplers[0]).toMatchObject({ item: 0, counts: { valid: 15, explore: 0, miss: 0 }, achieved: { valid: 100, explore: 0, miss: 0 } });
  });

  it('should read no summary for a run without a sampler scenario', async () => {
    const { reader, findMany } = build('httpbin', [{ pod: 0, gzip: summary(10) }]);

    expect((await reader.results('r1')).samplers).toEqual([]);
    expect(findMany).not.toHaveBeenCalledWith(expect.objectContaining({ select: { pod: true, gzip: true } }));
  });

  it('should skip a corrupt summary and log it with the run and pod', async () => {
    const { reader, warn } = build('deliveries', [
      { pod: 0, gzip: Buffer.from('not gzip') },
      { pod: 1, gzip: summary(5) },
    ]);

    const { samplers } = await reader.results('r1');

    expect(samplers[0]?.counts.valid).toBe(5);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ runId: 'r1', pod: 0 }));
  });
});
