import path from 'node:path';
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { loadAppConfig } from '@common/appConfig';
import type { HttpStatusError } from '@common/errors';
import { ScenarioSource } from '@src/scenarios/scenarioSource';
import { peakRate, podCount, preAllocatedVus, deadlineSec, lockKey, planRun, vusFit, quantityMi, type RunRequest } from '@src/runs/models/planning';

const config = loadAppConfig(path.resolve('tests/fixtures/app.test.yaml'), process.env);
let scenarios: ScenarioSource;
let readOnly: ScenarioSource;

const request = (overrides: Partial<RunRequest> = {}): RunRequest => ({
  environment: 'dev',
  items: [{ scenario: 'httpbin', profile: 'load', rate: 50, durationSec: 60 }],
  targets: { httpbin: 'http://httpbin.test:8080' },
  startedBy: 'unit test',
  ...overrides,
});

const refusal = (fn: () => unknown): HttpStatusError => {
  try {
    fn();
  } catch (err) {
    return err as HttpStatusError;
  }
  throw new Error('the run was not refused');
};

describe('planning', () => {
  beforeAll(async () => {
    scenarios = await ScenarioSource.load(config.scenariosDir);
    const manifests = scenarios.manifests.map((m) => ({ ...m, writeEnabled: undefined }));
    readOnly = Object.create(scenarios, { manifests: { value: manifests } }) as ScenarioSource;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('peakRate', () => {
    const peakOf = (items: RunRequest['items']): number =>
      peakRate(scenarios.buildOptions({ runId: 'p', items, targets: { httpbin: 'http://h' }, safety: { errorRate: 0.5, p99Ms: 1000 } }));

    it.each([
      ['load', 100, 100],
      ['soak', 40, 40],
      ['smoke', 50, 2],
      ['stress', 10, 20],
      ['spike', 100, 100],
      ['breakpoint', 300, 300],
    ])('should give %s at rate %i a peak of %i req/s', (profile, rate, peak) => {
      expect(peakOf([{ scenario: 'httpbin', profile, rate, durationSec: 100 }])).toBe(peak);
    });

    it('should sum the items, which run at the same time', () => {
      expect(
        peakOf([
          { scenario: 'httpbin', profile: 'load', rate: 30, durationSec: 60 },
          { scenario: 'httpbin', profile: 'stress', rate: 10, durationSec: 60 },
        ])
      ).toBe(50);
    });
  });

  describe('podCount', () => {
    it.each([
      [1, 100, 1],
      [100, 100, 1],
      [101, 100, 2],
      [450, 200, 3],
    ])('should need, for peak %i and capacity %i with few VUs, %i pods', (peak, capacity, pods) => {
      expect(podCount(peak, 1, capacity, 100)).toBe(pods);
    });

    it.each([
      [100, 100, 1],
      [101, 100, 2],
      [750, 100, 8],
    ])('should need, for %i VUs at %i VUs per pod with a low rate, %i pods', (vus, vusPerPod, pods) => {
      expect(podCount(1, vus, 200, vusPerPod)).toBe(pods);
    });

    it('should split a slow API run at 100 req/s into enough pods for its 750 VUs, not one', () => {
      expect(podCount(100, 750, 200, 100)).toBe(8);
    });

    it('should take the larger of the rate and the VU counts', () => {
      expect(podCount(1000, 300, 200, 100)).toBe(5);
      expect(podCount(300, 1000, 200, 100)).toBe(10);
    });
  });

  describe('preAllocatedVus', () => {
    it('should sum the VUs every item starts with, since the items run at the same time', () => {
      expect(
        preAllocatedVus({
          scenarios: {
            a: { executor: 'constant-arrival-rate', preAllocatedVUs: 12 },
            b: { executor: 'ramping-arrival-rate', preAllocatedVUs: 3 },
            c: { executor: 'shared-iterations' },
          },
        })
      ).toBe(15);
    });
  });

  describe('quantityMi', () => {
    it.each([
      ['512Mi', 512],
      ['1Gi', 1024],
      ['1048576', 1],
      ['512M', 488.28125],
      ['1.5Gi', 1536],
    ])('should read %s as %f MiB', (quantity, mi) => {
      expect(quantityMi(quantity)).toBeCloseTo(mi);
    });
  });

  describe('vusFit', () => {
    const kubernetes = {
      ...config.kubernetes,
      resources: { ...config.kubernetes.resources, limits: { memory: '512Mi' } },
      podBaseMemoryMi: 128,
      memoryPerVuMi: 3.3,
    };

    it('should fit the VUs in 90% of the limit after the base: 512Mi, base 128 and 3.3 MiB give 100', () => {
      expect(vusFit(kubernetes)).toBe(100);
    });

    it("should use a scenario's MiB per VU instead of the configured one, higher or lower", () => {
      expect(vusFit(kubernetes, 6.6)).toBe(50);
      expect(vusFit(kubernetes, 1.65)).toBe(201);
    });

    it('should hold at least one VU', () => {
      expect(vusFit({ ...kubernetes, podBaseMemoryMi: 1000 })).toBe(1);
    });

    it('should use vusPerPod for a pod without a memory limit', () => {
      expect(vusFit({ ...kubernetes, resources: { requests: {}, limits: {} } })).toBe(kubernetes.vusPerPod);
    });
  });

  describe('deadlineSec', () => {
    const scenario = { executor: 'constant-arrival-rate' };

    it('should cover setup, the load, the graceful stop and teardown, plus the margin', () => {
      expect(deadlineSec({ scenarios: { a: scenario }, setupTimeout: '150s', teardownTimeout: '180s' }, 60, 120)).toBe(150 + 60 + 30 + 180 + 120);
    });

    it("should use k6's 60 s defaults for timeouts the options leave out", () => {
      expect(deadlineSec({ scenarios: { a: scenario } }, 30, 120)).toBe(60 + 30 + 30 + 60 + 120);
    });

    it('should use the longest graceful stop an item sets', () => {
      expect(deadlineSec({ scenarios: { a: scenario, b: { ...scenario, gracefulStop: '90s' } } }, 30, 120)).toBe(60 + 30 + 90 + 60 + 120);
    });

    it('should refuse a timeout it cannot read rather than guess a deadline', () => {
      expect(() => deadlineSec({ scenarios: { a: scenario }, setupTimeout: '2m' }, 30, 120)).toThrow('setupTimeout "2m"');
    });
  });

  describe('lockKey', () => {
    it('should use the lowercase hostname, so scheme, port and path share one lock', () => {
      const keys = ['http://svc', 'https://svc', 'http://svc:8080/api/v1?x=1', 'http://SVC:80'].map((u) => lockKey(new URL(u)));

      expect(new Set(keys)).toEqual(new Set(['svc']));
    });
  });

  describe('planRun', () => {
    it('should plan pods, the deadline and the locks for an allowed run', () => {
      const plan = planRun(
        request({
          items: [
            { scenario: 'httpbin', profile: 'load', rate: 150, durationSec: 60 },
            { scenario: 'httpbin', profile: 'smoke', rate: 1, durationSec: 30 },
          ],
          targets: { httpbin: 'http://httpbin.test:8080/base', unused: 'http://elsewhere' },
        }),
        'run-1',
        config,
        readOnly
      );

      expect(plan).toMatchObject({ peakRate: 151, pods: 2, deadlineSec: 540, lockKeys: ['httpbin.test'] });
      expect(plan.run).toEqual({
        runId: 'run-1',
        items: [
          { scenario: 'httpbin', profile: 'load', rate: 150, durationSec: 60 },
          { scenario: 'httpbin', profile: 'smoke', rate: 1, durationSec: 30 },
        ],
        overall: undefined,
        targets: { httpbin: 'http://httpbin.test:8080/base' },
        safety: { errorRate: 0.2, p99Ms: 5000 },
        pods: 2,
        maxVusPerPod: 50,
      });
    });

    it.each<[string, Partial<RunRequest>, string]>([
      ['an unknown environment', { environment: 'qa' }, 'unknown environment "qa"'],
      ['an unknown scenario', { items: [{ scenario: 'nope', profile: 'load', rate: 1, durationSec: 60 }] }, 'unknown scenario "nope"'],
      ['a missing target', { targets: {} }, 'no target URL for "httpbin"'],
      [
        'a host outside the allowlist',
        { targets: { httpbin: 'http://prod-db.internal' } },
        'target host "prod-db.internal" of httpbin is not allowed in dev',
      ],
      [
        'a peak over the rate cap',
        { items: [{ scenario: 'httpbin', profile: 'stress', rate: 300, durationSec: 60 }] },
        'peak rate 600 req/s is over the dev limit of 500 req/s',
      ],
      [
        'more pods than the limit',
        { items: [{ scenario: 'httpbin', profile: 'load', rate: 450, durationSec: 60 }] },
        'the run needs 5 pods, over the limit of 3',
      ],
      ['a target without a host', { targets: { httpbin: 'http://:80' } }, 'target URL of httpbin is not valid'],
      ['an unparseable target', { targets: { httpbin: 'http://[x' } }, 'target URL of httpbin is not valid'],
      ['a target with credentials', { targets: { httpbin: 'http://user:pw@httpbin.test' } }, 'must not contain credentials'],
      ['a target with a backslash', { targets: { httpbin: 'http://httpbin.test\\@evil.com/' } }, 'must not contain a backslash'],
      [
        'a target with a query string',
        { targets: { httpbin: 'http://httpbin.test/x?token=1' } },
        'target for "httpbin" must not have a query or fragment',
      ],
      ['a target with an empty query', { targets: { httpbin: 'http://httpbin.test/x?' } }, 'must not have a query or fragment'],
      ['a target with a fragment', { targets: { httpbin: 'http://httpbin.test/x#frag' } }, 'must not have a query or fragment'],
      ['a target with another scheme', { targets: { httpbin: 'ftp://httpbin.test' } }, 'must use http or https'],
      [
        'a target breaking two guards, with the first in guard order reported',
        { targets: { httpbin: 'ftp://user:pw@evil.com' } },
        'must not contain credentials',
      ],
      ['production without confirmation', { environment: 'prod' }, 'prod is production: set confirmEnvironment to "prod"'],
      ['production with the wrong name', { environment: 'prod', confirmEnvironment: 'dev' }, 'prod is production: set confirmEnvironment to "prod"'],
    ])('should refuse %s with a 400', (_, overrides, message) => {
      const err = refusal(() => planRun(request(overrides), 'run-1', config, scenarios));

      expect(err.status).toBe(400);
      expect(err.message).toContain(message);
    });

    it('should plan any peak in an environment without a rate limit', () => {
      const unlimited = { ...config, environments: config.environments.map((e) => (e.name === 'dev' ? { ...e, maxRate: undefined } : e)) };
      const fast = request({ items: [{ scenario: 'httpbin', profile: 'stress', rate: 300, durationSec: 60 }] });

      expect(planRun(fast, 'run-1', { ...unlimited, limits: { ...config.limits, maxPodsPerRun: 10 } }, scenarios).pods).toBe(6);
    });

    it('should plan more pods when the VUs, not the rate, need them', () => {
      const lowVuBudget = { ...config, kubernetes: { ...config.kubernetes, vusPerPod: 4 } };
      const wide = request({ items: [{ scenario: 'httpbin', profile: 'load', rate: 150, durationSec: 60 }] });

      expect(planRun(wide, 'run-1', lowVuBudget, scenarios).pods).toBe(3);
    });

    describe('memory fit', () => {
      const wide = request({ items: [{ scenario: 'httpbin', profile: 'load', rate: 150, durationSec: 60 }] });
      // 150 req/s need 12 VUs and 2 pods for the rate; 256Mi, base 64 and 1 MiB per VU hold 166 per pod, above vusPerPod.
      const withMemory = (kubernetes: Partial<typeof config.kubernetes>) => ({ ...config, kubernetes: { ...config.kubernetes, ...kubernetes } });

      it('should plan by the configured VUs per pod when the memory holds more', () => {
        const plan = planRun(wide, 'run-1', config, scenarios);

        expect(plan.pods).toBe(2);
        expect(plan.run.maxVusPerPod).toBe(50);
      });

      it('should plan more pods when the memory holds fewer VUs than vusPerPod', () => {
        const plan = planRun(wide, 'run-1', withMemory({ memoryPerVuMi: 33 }), scenarios);

        expect(plan.run.maxVusPerPod).toBe(5);
        expect(plan.pods).toBe(3);
      });

      it("should plan by the scenario's MiB per VU when its manifest sets one", () => {
        vi.spyOn(scenarios, 'memoryPerVuMiOf').mockReturnValue(33);
        const plan = planRun(wide, 'run-1', config, scenarios);

        expect(plan.run.maxVusPerPod).toBe(5);
        expect(plan.pods).toBe(3);
      });

      it("should plan by a scenario's lower MiB per VU over a higher configured one", () => {
        vi.spyOn(scenarios, 'memoryPerVuMiOf').mockReturnValue(1);

        expect(planRun(wide, 'run-1', withMemory({ memoryPerVuMi: 33 }), scenarios).pods).toBe(2);
      });

      it('should size every pod for the costliest scenario of a run, using the configured value for one without', () => {
        vi.spyOn(scenarios, 'memoryPerVuMiOf').mockImplementation((name) => (name === 'httpbin-get' ? 33 : undefined));
        const mixed = request({
          items: [
            { scenario: 'httpbin', profile: 'load', rate: 75, durationSec: 60 },
            { scenario: 'httpbin-get', profile: 'load', rate: 75, durationSec: 60 },
          ],
          targets: { httpbin: 'http://httpbin.test:8080', 'httpbin-get': 'http://httpbin.test:8080' },
        });

        expect(planRun(mixed, 'run-1', config, scenarios).run.maxVusPerPod).toBe(5);
      });

      it('should refuse a run whose memory-fitted pods are over the limit', () => {
        const err = refusal(() => planRun(wide, 'run-1', withMemory({ memoryPerVuMi: 80 }), scenarios));

        expect(err.status).toBe(400);
        expect(err.message).toContain('the run needs 6 pods, over the limit of 3');
      });
    });

    it('should refuse a run whose VUs need more pods than the limit', () => {
      const lowVuBudget = { ...config, kubernetes: { ...config.kubernetes, vusPerPod: 2 } };
      const wide = request({ items: [{ scenario: 'httpbin', profile: 'load', rate: 150, durationSec: 60 }] });
      const err = refusal(() => planRun(wide, 'run-1', lowVuBudget, scenarios));

      expect(err.status).toBe(400);
      expect(err.message).toContain('the run needs 6 pods, over the limit of 3');
    });

    it('should plan a multi-pod run of the write-enabled httpbin scenario', () => {
      const wide = request({ items: [{ scenario: 'httpbin', profile: 'load', rate: 150, durationSec: 60 }] });

      expect(planRun(wide, 'run-1', config, scenarios).pods).toBe(2);
    });

    it('should plan a multi-pod run of the read-only httpbin-get scenario', () => {
      const wide = request({
        items: [{ scenario: 'httpbin-get', profile: 'load', rate: 150, durationSec: 60 }],
        targets: { 'httpbin-get': 'http://httpbin.test' },
      });

      expect(planRun(wide, 'run-1', config, scenarios).pods).toBe(2);
    });

    describe('mix', () => {
      const withMix = (mix?: Record<string, number>): RunRequest =>
        request({
          items: [{ scenario: 'deliveries-api-writes', profile: 'load', rate: 5, durationSec: 60, ...(mix ? { mix } : {}) }],
          targets: { 'deliveries-api-writes': 'http://httpbin.test:8080', 'zones-api': 'http://other.test:8080' },
        });

      it('should pass a mix through to the run config for a scenario with a sampler', () => {
        const plan = planRun(withMix({ valid: 50, explore: 30 }), 'run-1', config, scenarios);

        expect(plan.run.items[0]?.mix).toEqual({ valid: 50, explore: 30 });
      });

      it.each([
        ['a mix over 100', { valid: 80, explore: 30 }, 'items[0]: mix adds up to 110, over 100'],
        ['three fields not adding to 100', { valid: 50, explore: 30, miss: 10 }, 'must add up to 100'],
        ['a fractional share', { valid: 50.5 }, 'mix.valid must be a whole number from 0 to 100'],
        ['a negative share', { miss: -1 }, 'mix.miss must be a whole number from 0 to 100'],
        ['an unknown field', { other: 5 }, 'unknown mix field "other"'],
      ])('should refuse %s with a 400 naming the item', (_, mix, message) => {
        const err = refusal(() => planRun(withMix(mix), 'run-1', config, scenarios));

        expect(err.status).toBe(400);
        expect(err.message).toContain(message);
      });

      it('should refuse a mix on a scenario without a sampler', () => {
        const err = refusal(() =>
          planRun(
            request({ items: [{ scenario: 'httpbin', profile: 'load', rate: 5, durationSec: 60, mix: { valid: 50 } }] }),
            'run-1',
            config,
            scenarios
          )
        );

        expect(err.status).toBe(400);
        expect(err.message).toContain('httpbin has no sampler');
      });
    });

    describe('sources', () => {
      const withSource = (overrides: Partial<RunRequest['items'][number]> = {}, targets?: Record<string, string>): RunRequest =>
        request({
          items: [{ scenario: 'deliveries-api-writes', profile: 'load', rate: 5, durationSec: 60, ...overrides }],
          targets: targets ?? { 'deliveries-api-writes': 'http://httpbin.test:8080', 'zones-api': 'http://other.test:8080' },
        });

      it('should keep the source target in the run and lock only the scenario target', () => {
        const plan = planRun(withSource({ values: { zone: ['a', 'b'] } }), 'run-1', config, scenarios);

        expect(plan.run.targets).toEqual({ 'deliveries-api-writes': 'http://httpbin.test:8080/', 'zones-api': 'http://other.test:8080/' });
        expect(plan.run.items[0]?.values).toEqual({ zone: ['a', 'b'] });
        expect(plan.lockKeys).toEqual(['httpbin.test']);
      });

      it.each([
        [
          'a values key that is not a source param',
          withSource({ values: { stops: ['a'] } }),
          'items[0]: values.stops: not a source param of deliveries-api-writes',
        ],
        ['an unknown values key', withSource({ values: { nope: ['a'] } }), 'values.nope: not a source param'],
        ['an empty list of picks', withSource({ values: { zone: [] } }), 'values.zone must be a non-empty list'],
        [
          'a source target that is missing',
          withSource({}, { 'deliveries-api-writes': 'http://httpbin.test:8080' }),
          'items[0]: source "zones": no target URL for "zones-api"',
        ],
        [
          'a source target on a host that is not allowed',
          withSource({}, { 'deliveries-api-writes': 'http://httpbin.test:8080', 'zones-api': 'http://evil.test' }),
          'target host "evil.test" of zones-api is not allowed in dev',
        ],
        [
          'a source target that is not a URL',
          withSource({}, { 'deliveries-api-writes': 'http://httpbin.test:8080', 'zones-api': 'nope' }),
          'target URL of zones-api is not valid',
        ],
        [
          'a source target with a query',
          withSource({}, { 'deliveries-api-writes': 'http://httpbin.test:8080', 'zones-api': 'http://other.test?a=1' }),
          'target for "zones-api" must not have a query',
        ],
      ])('should refuse %s with a 400', (_, req, message) => {
        const err = refusal(() => planRun(req, 'run-1', config, scenarios));

        expect(err.status).toBe(400);
        expect(err.message).toContain(message);
      });
    });

    it.each(['Run_1', 'a'.repeat(60), '-a', 'a.b', ''])('should refuse the run id "%s" before any other check', (runId) => {
      const err = refusal(() => planRun(request({ environment: 'qa' }), runId, config, scenarios));

      expect(err.status).toBe(400);
      expect(err.message).toContain('run id must be a lowercase DNS label');
    });

    it.each(['550e8400-e29b-41d4-a716-446655440000', 'a'.repeat(54)])('should accept the run id "%s"', (runId) => {
      expect(planRun(request(), runId, config, scenarios).run.runId).toBe(runId);
    });

    it('should de-duplicate and sort the lock keys of several items', () => {
      const wide = { ...config, environments: [{ ...config.environments[0]!, allowedHosts: ['b.test', 'a.test'] }] };
      const plan = planRun(
        request({
          items: [
            { scenario: 'httpbin', profile: 'load', rate: 10, durationSec: 60 },
            { scenario: 'other', profile: 'load', rate: 10, durationSec: 60 },
            { scenario: 'third', profile: 'load', rate: 10, durationSec: 60 },
          ],
          targets: { httpbin: 'http://b.test', other: 'https://b.test:8443', third: 'http://a.test' },
        }),
        'run-1',
        wide,
        { buildOptions: () => ({ scenarios: {} }), sourcesOf: () => ({}), memoryPerVuMiOf: () => undefined } as unknown as ScenarioSource
      );

      expect(plan.lockKeys).toEqual(['a.test', 'b.test']);
    });

    it('should accept an uppercase scheme and host and lowercase the host', () => {
      const plan = planRun(request({ targets: { httpbin: 'HTTP://HTTPBIN.TEST/x' } }), 'run-1', config, scenarios);

      expect(plan.lockKeys).toEqual(['httpbin.test']);
    });

    it('should allow production when the typed name matches', () => {
      expect(planRun(request({ environment: 'prod', confirmEnvironment: 'prod' }), 'run-1', config, scenarios).environment.name).toBe('prod');
    });
  });
});
