import path from 'node:path';
import type { Logger } from 'pino';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { loadAppConfig, type AppConfig } from '@common/appConfig';
import { Discovery, mapLimit, scanApiName } from '@src/catalog/models/discovery';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import type { KubeClient } from '@src/kube/kubeClient';

const fixture = loadAppConfig(path.resolve('tests/fixtures/app.test.yaml'), process.env);

function setup(scanIntervalSec: number): { discovery: Discovery; findMany: ReturnType<typeof vi.fn>; logError: ReturnType<typeof vi.fn> } {
  const config: AppConfig = { ...fixture, discovery: { ...fixture.discovery, scanIntervalSec } };
  const findMany = vi.fn().mockResolvedValue([]);
  const logError = vi.fn();
  const logger = { error: logError, info: vi.fn() } as unknown as Logger;
  const prisma = {
    api: { findMany },
    namespaceScan: { findMany: vi.fn().mockResolvedValue([]), upsert: vi.fn().mockResolvedValue({}) },
  } as unknown as PrismaClient;
  const kube = { listServices: vi.fn().mockResolvedValue([]) } as unknown as KubeClient;
  return { discovery: new Discovery(logger, prisma, kube, config), findMany, logError };
}

describe('Discovery timer', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('should scan every environment at start and then every scanIntervalSec, until stopped', async () => {
    vi.useFakeTimers();
    const { discovery, findMany, logError } = setup(60);

    discovery.start();
    await vi.advanceTimersByTimeAsync(0);

    // Two reads per environment: the manual APIs, then the APIs whose endpoints are refreshed.
    expect(findMany).toHaveBeenCalledTimes(4);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(findMany).toHaveBeenCalledTimes(8);
    expect(logError).not.toHaveBeenCalled();

    await discovery.stop();
    await vi.advanceTimersByTimeAsync(120_000);

    expect(findMany).toHaveBeenCalledTimes(8);
  });

  it('should not schedule scans when scanIntervalSec is 0', async () => {
    vi.useFakeTimers();
    const { discovery, findMany } = setup(0);

    discovery.start();
    await vi.advanceTimersByTimeAsync(3_600_000);

    expect(findMany).not.toHaveBeenCalled();
  });

  it('should log a failed scan and keep scanning the other environments', async () => {
    vi.useFakeTimers();
    const { discovery, findMany, logError } = setup(60);
    findMany.mockRejectedValueOnce(new Error('db down'));

    discovery.start();
    await vi.advanceTimersByTimeAsync(0);
    await discovery.stop();

    expect(logError).toHaveBeenCalledWith(expect.objectContaining({ msg: 'scan failed', environment: 'dev' }));
    expect(logError).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledTimes(3);
  });
});

describe('scanApiName', () => {
  it.each([
    ['nginx', 'Swagger Petstore', 'nginx-swagger-petstore'],
    ['petstore', 'petstore', 'petstore'],
    ['orders', 'Orders API', 'orders-api'],
    ['job', 'job', 'job'],
    ['job', 'jobber', 'job-jobber'],
    ['svc', '  --Hello__World!!  ', 'svc-hello-world'],
    ['svc', '!!!', 'svc'],
    ['svc', '', 'svc'],
    ['svc', undefined, 'svc'],
    ['svc', 42, 'svc'],
  ])('should name %s with title %j as %s', (base, title, expected) => {
    expect(scanApiName(base, title)).toBe(expected);
  });

  it('should cut the name at 63 characters without a trailing dash', () => {
    expect(scanApiName('a'.repeat(60), 'bc def')).toBe(`${'a'.repeat(60)}-bc`);
    expect(scanApiName('a'.repeat(61), 'b cdef')).toBe(`${'a'.repeat(61)}-b`);
    expect(scanApiName('a'.repeat(62), 'b')).toBe('a'.repeat(62));
  });

  it('should keep the base when the cut name is not a valid API name', () => {
    expect(scanApiName('-x', 'y')).toBe('-x');
  });
});

describe('mapLimit', () => {
  it('should keep the order and run at most the limit at once', async () => {
    let active = 0;
    let peak = 0;
    const result = await mapLimit([1, 2, 3, 4, 5], 2, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return n * 10;
    });

    expect(result).toEqual([10, 20, 30, 40, 50]);
    expect(peak).toBe(2);
  });

  it('should return an empty list for no items', async () => {
    await expect(mapLimit([], 8, async () => Promise.resolve(1))).resolves.toEqual([]);
  });
});
