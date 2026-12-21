import { describe, expect, it } from 'vitest';
import type { TargetMetrics } from './api';
import { hasPending, serviceCards } from './serviceMetricsView';

const target = (over: Partial<TargetMetrics>): TargetMetrics => ({
  target: 'orders',
  status: 'ok',
  message: null,
  copiedAt: '2026-11-18T10:05:00.000Z',
  restarts: 0,
  series: [],
  pods: [],
  ...over,
});

const points = (...values: number[]): [number, number][] => values.map((v, i) => [1_795_000_000 + i * 30, v]);

describe('serviceCards', () => {
  it('should draw one chart row per series copied, titled and formatted for its unit, on the times of its own points', () => {
    const [card] = serviceCards([
      target({
        series: [
          { name: 'cpu', unit: 'cores', points: points(0.0102, 0.0157) },
          { name: 'memory', unit: 'bytes', points: points(197_148_672, 197_206_016) },
          { name: 'p95Ms', unit: 'ms', points: points(96.5, 290) },
          { name: 'rate', unit: 'req/s', points: points(0.0667, 0.0667) },
          { name: 'errors5xx', unit: 'req/s', points: points(0, 0.0333) },
        ],
      }),
    ]);

    expect(card?.rows.map((r) => [r.title, r.series[0]?.data])).toEqual([
      ['CPU per pod, average', [0.0102, 0.0157]],
      ['Memory per pod, average', [197_148_672, 197_206_016]],
      ['p95 latency', [96.5, 290]],
      ['Requests, req/s', [0.0667, 0.0667]],
      ['5xx, req/s', [0, 0.0333]],
    ]);
    expect(card?.rows[0]?.times.map((t) => t.getTime())).toEqual([1_795_000_000_000, 1_795_000_030_000]);
    expect(card?.rows.map((r) => r.format(1536))).toEqual(['1500 cores', '1.5 KB', '1536 ms', '1536/s', '1536/s']);
  });

  describe('limits', () => {
    const cpu = { name: 'cpu', unit: 'cores', points: points(0.2, 0.5, 0.4) } as const;
    const cpuLimit = { name: 'cpuLimit', unit: 'cores', points: points(1, 1, 1) } as const;

    it('should draw the limit as a dashed line on the usage row, not as a row of its own', () => {
      const [card] = serviceCards([target({ series: [cpu, cpuLimit] })]);

      expect(card?.rows).toHaveLength(1);
      expect(card?.rows[0]?.series).toEqual([
        { label: 'CPU per pod, average', data: [0.2, 0.5, 0.4] },
        { label: 'Limit', data: [1, 1, 1], dashed: true },
      ]);
    });

    it('should say the peak as a percent of the limit at the time of the peak', () => {
      const changing = { ...cpuLimit, points: points(1, 2, 1) };

      expect(serviceCards([target({ series: [cpu, cpuLimit] })])[0]?.rows[0]?.note).toBe('peak 50% of limit');
      expect(serviceCards([target({ series: [cpu, changing] })])[0]?.rows[0]?.note).toBe('peak 25% of limit');
    });

    it('should say no limit, and draw no limit line, when the service has none', () => {
      const [row] = serviceCards([target({ series: [cpu] })])[0]?.rows ?? [];

      expect(row?.note).toBe('no limit');
      expect(row?.series).toHaveLength(1);
    });

    it('should say no limit when the limit has no point at the time of the peak', () => {
      const late = { ...cpuLimit, points: [[1_795_000_900, 1]] as [number, number][] };

      expect(serviceCards([target({ series: [cpu, late] })])[0]?.rows[0]?.note).toBe('no limit');
    });

    it('should match memory to its own limit', () => {
      const memory = { name: 'memory', unit: 'bytes', points: points(100, 200) } as const;
      const memoryLimit = { name: 'memoryLimit', unit: 'bytes', points: points(400, 400) } as const;

      expect(serviceCards([target({ series: [cpu, cpuLimit, memory, memoryLimit] })])[0]?.rows.map((r) => r.note)).toEqual(['peak 50% of limit', 'peak 50% of limit']);
    });
  });

  describe('pods', () => {
    const pod = (name: string, limit: boolean): TargetMetrics['pods'][number] => ({
      pod: name,
      series: [
        { name: 'cpu', unit: 'cores', points: points(0.1, 0.3) },
        { name: 'memory', unit: 'bytes', points: points(100, 200) },
        ...(limit ? ([{ name: 'cpuLimit', unit: 'cores', points: points(0.6, 0.6) }] as const) : []),
      ],
    });

    it('should list each pod with its own CPU and memory rows, and its own limit line and percent', () => {
      const [card] = serviceCards([target({ pods: [pod('orders-a', true), pod('orders-b', false)] })]);

      expect(card?.pods.map((p) => [p.pod, p.rows.map((r) => [r.title, r.note, r.series.length])])).toEqual([
        ['orders-a', [['CPU, cores', 'peak 50% of limit', 2], ['Memory', 'no limit', 1]]],
        ['orders-b', [['CPU, cores', 'no limit', 1], ['Memory', 'no limit', 1]]],
      ]);
    });

    it('should have no pods to list when none were copied', () => {
      expect(serviceCards([target({})])[0]?.pods).toEqual([]);
    });

    it('should leave out a pod that has only a limit', () => {
      const only: TargetMetrics['pods'][number] = { pod: 'x', series: [{ name: 'cpuLimit', unit: 'cores', points: points(1) }] };

      expect(serviceCards([target({ pods: [only] })])[0]?.pods).toEqual([]);
    });
  });

  it('should show the restarts as a number, and say so when an ok or partial target has none', () => {
    const [none, some, zero, partial, other] = serviceCards([
      target({ restarts: null }),
      target({ restarts: 3 }),
      target({ restarts: 0 }),
      target({ restarts: null, status: 'partial', message: 'no data for p95Ms' }),
      target({ restarts: null, status: 'notScanned' }),
    ]);

    expect(none?.restarts).toBe('Restarts not reported');
    expect(some?.restarts).toBe('3 restarts during the run');
    expect(zero?.restarts).toBe('0 restarts during the run');
    expect(partial?.restarts).toBe('Restarts not reported');
    expect(other?.restarts).toBeNull();
  });

  it('should say one restart in the singular', () => {
    expect(serviceCards([target({ restarts: 1 })])[0]?.restarts).toBe('1 restart during the run');
  });

  it.each([
    ['ok', null, null],
    ['partial', 'no data for restarts', 'Not every series was reported: no data for restarts.'],
    ['notReported', "no metrics from the Service's pods in the run window", 'The service reports no metrics, so there are none to show.'],
    ['notScanned', 'no Service in the cluster has this address', "The target's pods are unknown: no Service in the cluster has this address."],
    ['notScanned', null, "The target's pods are unknown."],
    ['notConfigured', null, 'This environment has no Prometheus address, so service metrics were not copied.'],
    ['unavailable', 'cannot reach Prometheus: connect ECONNREFUSED', 'Prometheus could not be asked (cannot reach Prometheus: connect ECONNREFUSED). Retry to copy them again.'],
    ['pending', null, 'Not copied yet: service metrics are copied shortly after the run ends.'],
    ['notCopied', null, 'Service metrics were not copied for this run.'],
  ] as const)('should say %s in words', (status, message, text) => {
    expect(serviceCards([target({ status, message })])[0]?.statusText).toBe(text);
  });

  it('should show Retry only for an unavailable target', () => {
    const cards = serviceCards(
      (['ok', 'partial', 'notReported', 'notScanned', 'notConfigured', 'unavailable', 'pending', 'notCopied'] as const).map((status) => target({ status })),
    );

    expect(cards.filter((c) => c.retry).map((c) => c.status)).toEqual(['unavailable']);
  });

  it('should keep the targets in the order given', () => {
    expect(serviceCards([target({ target: 'b' }), target({ target: 'a' })]).map((c) => c.target)).toEqual(['b', 'a']);
  });
});

describe('hasPending', () => {
  it('should be true while any target is pending, so the report keeps asking', () => {
    expect(hasPending([target({ status: 'ok' }), target({ status: 'pending' })])).toBe(true);
  });

  it.each(['ok', 'partial', 'notReported', 'notScanned', 'notConfigured', 'unavailable', 'notCopied'] as const)('should be false for %s', (status) => {
    expect(hasPending([target({ status })])).toBe(false);
  });

  it('should be false without targets', () => {
    expect(hasPending([])).toBe(false);
  });
});

