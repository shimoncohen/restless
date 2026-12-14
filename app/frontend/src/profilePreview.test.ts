import { describe, expect, it } from 'vitest';
import { previewLoad } from './profilePreview';

describe('profilePreview', () => {
  it('should ramp a load profile up, hold and ramp down', () => {
    expect(previewLoad([{ profile: 'load', rate: 20, durationSec: 30 }])).toEqual({
      points: [
        { t: 0, rate: 0 },
        { t: 3, rate: 20 },
        { t: 27, rate: 20 },
        { t: 30, rate: 0 },
      ],
      peak: 20,
      unknownProfiles: [],
      durationSec: 30,
    });
  });

  it('should show a constant rate starting and stopping as jumps', () => {
    expect(previewLoad([{ profile: 'smoke', rate: 50, durationSec: 10 }])?.points).toEqual([
      { t: 0, rate: 0 },
      { t: 0, rate: 2 },
      { t: 10, rate: 2 },
      { t: 10, rate: 0 },
    ]);
  });

  it('should add items that run together and count the peak as the API does', () => {
    const got = previewLoad([
      { profile: 'soak', rate: 10, durationSec: 20 },
      { profile: 'stress', rate: 5, durationSec: 40 },
    ]);
    expect(got?.peak).toBe(20);
    expect(got?.durationSec).toBe(40);
    expect(got?.points.find((p) => p.t === 8)?.rate).toBe(15);
    expect(got?.points.filter((p) => p.t === 20).map((p) => p.rate)).toEqual([18, 8]);
  });

  it('should name an unknown profile, draw no curve and count its rate as the peak', () => {
    const got = previewLoad([{ profile: 'custom', rate: 10, durationSec: 10 }, { profile: 'soak', rate: 5, durationSec: 10 }]);
    expect(got).toMatchObject({ points: [], unknownProfiles: ['custom'], peak: 15 });
  });

  it('should time and peak a stress profile like k6', () => {
    const got = previewLoad([{ profile: 'stress', rate: 10, durationSec: 100 }]);
    expect(got?.peak).toBe(20);
    expect([...new Set(got?.points.map((p) => p.t))]).toEqual([0, 20, 35, 50, 65, 80, 90, 100]);
  });

  it('should round spike stages to whole seconds, at least 1, summing to the duration', () => {
    const got = previewLoad([{ profile: 'spike', rate: 50, durationSec: 10 }]);
    expect(got?.peak).toBe(50);
    expect(got?.durationSec).toBe(10);
    expect([...new Set(got?.points.map((p) => p.t))]).toEqual([0, 3, 4, 6, 7, 10]);
  });

  it('should ramp a breakpoint profile over the whole duration', () => {
    const got = previewLoad([{ profile: 'breakpoint', rate: 40, durationSec: 60 }]);
    expect(got?.peak).toBe(40);
    expect(got?.points).toEqual([{ t: 0, rate: 0 }, { t: 60, rate: 40 }, { t: 60, rate: 0 }]);
  });

  it('should give no preview for an unfinished value', () => {
    expect(previewLoad([{ profile: 'load', rate: Number.NaN, durationSec: 10 }])).toBeUndefined();
  });
});
