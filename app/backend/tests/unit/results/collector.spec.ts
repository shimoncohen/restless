import type { Logger } from 'pino';
import { describe, it, expect, vi } from 'vitest';
import type { AppConfig } from '@common/appConfig';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import { Collector } from '@src/results/models/collector';
import type { ScenarioSource } from '@src/scenarios/scenarioSource';

describe('Collector.collectRuns', () => {
  it('should take the time again for each run, so a slow merge does not leave later runs with an earlier end time', async () => {
    const prisma = { run: { findMany: vi.fn().mockResolvedValue([{ id: 'a' }, { id: 'b' }]) } } as unknown as PrismaClient;
    const collector = new Collector({} as Logger, prisma, {} as AppConfig, {} as ScenarioSource);
    const seen: Date[] = [];
    vi.spyOn(collector as unknown as { collect: (run: unknown, now: Date) => Promise<void> }, 'collect').mockImplementation(async (_run, now) => {
      seen.push(now);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    await collector.collectRuns();

    expect(seen).toHaveLength(2);
    expect(seen[1]!.getTime()).toBeGreaterThan(seen[0]!.getTime());
  });
});
