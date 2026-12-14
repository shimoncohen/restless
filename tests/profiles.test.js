import { describe, it, expect } from 'vitest';
import { profiles } from '../scenarios/_profiles/index.js';

const seconds = (stages) => stages.reduce((sum, s) => sum + Number.parseInt(s.duration, 10), 0);

describe('profiles', () => {
  it('exposes the six built-in profiles', () => {
    expect(Object.keys(profiles)).toEqual(expect.arrayContaining(['breakpoint', 'load', 'smoke', 'soak', 'spike', 'stress']));
  });

  it('smoke caps the rate at 2 req/s', () => {
    expect(profiles.smoke({ rate: 50, durationSec: 30, latencyMs: 500 })).toEqual({
      executor: 'constant-arrival-rate', rate: 2, timeUnit: '1s', duration: '30s', preAllocatedVUs: 2, maxVUs: 8,
    });
  });

  it('load ramps up 10%, holds 80%, ramps down 10%', () => {
    expect(profiles.load({ rate: 100, durationSec: 100, latencyMs: 200 })).toEqual({
      executor: 'ramping-arrival-rate', startRate: 0, timeUnit: '1s', preAllocatedVUs: 30, maxVUs: 120,
      stages: [
        { duration: '10s', target: 100 },
        { duration: '80s', target: 100 },
        { duration: '10s', target: 0 },
      ],
    });
  });

  it('stress steps to 1.5x and 2x the rate and sizes VUs for 2x', () => {
    const s = profiles.stress({ rate: 10, durationSec: 100, latencyMs: 500 });
    expect(s.stages.map((x) => x.target)).toEqual([10, 10, 15, 15, 20, 20, 0]);
    expect(s.preAllocatedVUs).toBe(15);
  });

  it('spike starts at 10% of the rate, jumps, then recovers', () => {
    const s = profiles.spike({ rate: 100, durationSec: 100, latencyMs: 500 });
    expect(s.startRate).toBe(10);
    expect(s.stages).toEqual([
      { duration: '30s', target: 10 },
      { duration: '5s', target: 100 },
      { duration: '20s', target: 100 },
      { duration: '5s', target: 10 },
      { duration: '40s', target: 10 },
    ]);
  });

  it('soak holds a constant rate', () => {
    expect(profiles.soak({ rate: 100, durationSec: 3600, latencyMs: 500 })).toMatchObject({
      executor: 'constant-arrival-rate', rate: 100, duration: '3600s',
    });
  });

  it('breakpoint ramps linearly from 0 to the rate', () => {
    expect(profiles.breakpoint({ rate: 500, durationSec: 600, latencyMs: 500 })).toMatchObject({
      executor: 'ramping-arrival-rate', startRate: 0, stages: [{ duration: '600s', target: 500 }],
    });
  });

  it.each(['load', 'stress', 'spike', 'breakpoint'])('%s stages add up exactly to the duration', (name) => {
    for (const durationSec of [10, 11, 333, 3600]) {
      const s = profiles[name]({ rate: 37, durationSec, latencyMs: 500 });
      expect(seconds(s.stages)).toBe(durationSec);
      for (const stage of s.stages) expect(Number.parseInt(stage.duration, 10)).toBeGreaterThanOrEqual(1);
    }
  });

  it('sizes VUs as ceil(rate * latency * 1.5) pre-allocated and four times that at most', () => {
    const l = profiles.load({ rate: 7, durationSec: 100, latencyMs: 300 });
    expect(l.preAllocatedVUs).toBe(4);
    expect(l.maxVUs).toBe(16);
  });

  it('never allocates fewer than one VU', () => {
    expect(profiles.smoke({ rate: 1, durationSec: 5, latencyMs: 1 }).preAllocatedVUs).toBe(1);
  });
});
