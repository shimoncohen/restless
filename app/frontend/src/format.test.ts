import { describe, expect, it } from 'vitest';
import { formatBytes, formatCount, formatDuration, formatGoalValue, formatMs, formatPerSec, formatPercent, formatRate, joinNotes, peakNote } from './format';

describe('format', () => {
  it.each([
    [0, '0s'],
    [59.6, '1m 0s'],
    [65, '1m 5s'],
    [3725, '1h 2m 5s'],
  ])('should format %s seconds as %s', (sec, text) => {
    expect(formatDuration(sec)).toBe(text);
  });

  it('should show a dash for a missing value', () => {
    expect(formatMs(null)).toBe('–');
    expect(formatPercent(undefined)).toBe('–');
    expect(formatRate(null)).toBe('–');
  });

  it('should say the peak rate, or nothing when the run has none', () => {
    expect(peakNote(1.64)).toBe('peak 1.6 req/s');
    expect(peakNote(null)).toBeUndefined();
  });

  it('should join the goal note and the peak, whichever exist', () => {
    expect(joinNotes('goal ≥ 1 req/s, met', 'peak 1.6 req/s')).toEqual(['goal ≥ 1 req/s, met', ' · ', 'peak 1.6 req/s']);
    expect(joinNotes(undefined, 'peak 1.6 req/s')).toEqual(['peak 1.6 req/s']);
    expect(joinNotes('goal ≥ 1 req/s, met', undefined)).toEqual(['goal ≥ 1 req/s, met']);
    expect(joinNotes(undefined, undefined)).toBeUndefined();
  });

  it('should keep two decimals for small latencies and none for large ones', () => {
    expect(formatMs(1.0498)).toBe('1.05 ms');
    expect(formatMs(212.4)).toBe('212 ms');
  });

  it.each([
    [512, '512 B'],
    [1536, '1.5 KB'],
    [197_148_672, '188 MB'],
    [3_221_225_472, '3 GB'],
  ])('should format %s bytes as %s', (bytes, text) => {
    expect(formatBytes(bytes)).toBe(text);
  });

  it.each([
    [0, '0/s'],
    [0.0667, '0.067/s'],
    [5.421, '5.4/s'],
    [1536.4, '1536/s'],
  ])('should format %s requests per second as %s keeping the precision of small rates', (rate, text) => {
    expect(formatPerSec(rate)).toBe(text);
  });

  it('should format a goal by its kind', () => {
    expect(formatGoalValue('p95Ms', 200)).toBe('200 ms');
    expect(formatGoalValue('errorRate', 0.015)).toBe('1.5%');
    expect(formatGoalValue('minRate', 18.319)).toBe('18.3 req/s');
  });

  it('should group the thousands of a count', () => {
    expect(formatCount(1234567)).toBe('1,234,567');
    expect(formatCount(0)).toBe('0');
  });
});
