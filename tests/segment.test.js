import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';

const segment = (...args) =>
  spawnSync('sh', ['-c', '. docker/segment.sh && restless_segment "$@"', 'sh', ...args], { encoding: 'utf8' });

describe('restless_segment', () => {
  it.each([
    ['1', '0', '0:1 0,1'],
    ['2', '0', '0:1/2 0,1/2,1'],
    ['2', '1', '1/2:1 0,1/2,1'],
    ['3', '1', '1/3:2/3 0,1/3,2/3,1'],
    ['4', '3', '3/4:1 0,1/4,2/4,3/4,1'],
  ])('splits %s pods: pod %s gets "%s"', (n, i, want) => {
    const res = segment(n, i);
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe(want);
  });

  it('tiles 0 to 1 with the same sequence on every pod for 1 to 8 pods', () => {
    const frac = (t) => (t === '0' ? 0 : t === '1' ? 1 : Number(t.split('/')[0]) / Number(t.split('/')[1]));
    for (let n = 1; n <= 8; n++) {
      let prevTo = 0;
      const sequences = new Set();
      for (let i = 0; i < n; i++) {
        const res = segment(String(n), String(i));
        expect(res.status).toBe(0);
        const [range, sequence] = res.stdout.trim().split(' ');
        sequences.add(sequence);
        const [from, to] = range.split(':').map(frac);
        expect(from).toBeCloseTo(prevTo, 12);
        expect(to).toBeGreaterThan(from);
        prevTo = to;
      }
      expect(prevTo).toBe(1);
      expect(sequences.size).toBe(1);
    }
  });

  it.each([
    ['3', '3', 'must be below N'],
    ['x', '1', 'must be integers'],
    ['2', '', 'must be integers'],
  ])('refuses N=%s I=%s', (n, i, message) => {
    const res = segment(n, i);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(message);
  });
});
