import { describe, expect, it } from 'vitest';
import type { Run } from './api';
import { banner, cleanupNotice, elapsedSec, isActive, stateTone, totalSec } from './runState';

const run = (over: Partial<Run>): Run =>
  ({ state: 'running', startedAt: '2026-11-17T10:00:00.000Z', endedAt: null, items: [{ durationSec: 30 }, { durationSec: 90 }], reason: null, incomplete: false, ...over }) as Run;

describe('runState', () => {
  it('should treat pending to collecting as active', () => {
    expect(['pending', 'starting', 'running', 'collecting'].every((s) => isActive(s as Run['state']))).toBe(true);
    expect(['passed', 'failed', 'finished', 'aborted', 'error'].some((s) => isActive(s as Run['state']))).toBe(false);
  });

  it('should take the longest item as the run length', () => {
    expect(totalSec(run({}))).toBe(90);
  });

  it('should count elapsed time to now while running and to the end once ended', () => {
    const start = Date.parse('2026-11-17T10:00:00.000Z');

    expect(elapsedSec(run({}), start + 12_000)).toBe(12);
    expect(elapsedSec(run({ endedAt: '2026-11-17T10:00:40.000Z' }), start + 999_000)).toBe(40);
    expect(elapsedSec(run({ startedAt: null }), start)).toBe(0);
  });

  it('should pick a tone per state', () => {
    expect(stateTone('passed')).toBe('success');
    expect(stateTone('error')).toBe('error');
    expect(stateTone('aborted')).toBe('warning');
    expect(stateTone('running')).toBe('info');
  });

  it('should explain an incomplete verdict and a reason in the banner', () => {
    expect(banner(run({ state: 'failed', incomplete: true })).detail).toContain('only the pods');
    expect(banner(run({ state: 'error', reason: 'image pull failed' }))).toMatchObject({ tone: 'error', detail: 'image pull failed' });
  });

  it('should flag a failed or unconfirmed cleanup, and say nothing otherwise', () => {
    expect(cleanupNotice({ status: 'failed', message: 'DELETE /anything answered 500' })).toEqual({ tone: 'error', text: 'Cleanup failed: DELETE /anything answered 500' });
    expect(cleanupNotice({ status: 'unconfirmed', message: null })).toEqual({ tone: 'warning', text: 'Cleanup not confirmed' });
    expect(cleanupNotice({ status: 'ok', message: null })).toBeUndefined();
    expect(cleanupNotice({ status: 'none', message: null })).toBeUndefined();
  });
});

describe('banner at the breakpoint', () => {
  it('should say the run stopped at the breakpoint with the reason', () => {
    const got = banner(run({ state: 'failed', breakpointStoppedAt: '2026-11-17T10:00:20.000Z', reason: 'p95 latency above 1 ms' }));

    expect(got.title).toBe('Failed: a goal was not met');
    expect(got.detail).toContain('Stopped at the breakpoint: p95 latency above 1 ms');
  });

  it('should still say it when the run ended passed', () => {
    expect(banner(run({ state: 'passed', breakpointStoppedAt: '2026-11-17T10:00:20.000Z', reason: 'x' })).detail).toContain('Stopped at the breakpoint: x');
  });
});

describe('banner at the breakpoint in other states', () => {
  it.each(['aborted', 'error', 'finished'] as const)('should say it for a run that ended %s', (state) => {
    expect(banner(run({ state, breakpointStoppedAt: '2026-11-17T10:00:20.000Z', reason: 'breakpoint: p95Ms broke at about 480 req/s' })).detail).toBe('Stopped at the breakpoint: p95Ms broke at about 480 req/s');
  });
});
