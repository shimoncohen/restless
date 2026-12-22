import { describe, it, expect } from 'vitest';
import { namePattern } from '@src/catalog/models/scenarioTargets';

describe('namePattern', () => {
  it('should let * match any text, also none', () => {
    expect(namePattern('*catalog-nginx*').test('catalog-nginx')).toBe(true);
    expect(namePattern('*catalog-nginx*').test('team-a-catalog-nginx-v2')).toBe(true);
    expect(namePattern('a**b').test('ab')).toBe(true);
    expect(namePattern('*').test('')).toBe(true);
  });

  it('should match the whole name only', () => {
    expect(namePattern('nginx').test('nginx')).toBe(true);
    expect(namePattern('nginx').test('catalog-nginx')).toBe(false);
    expect(namePattern('nginx*').test('catalog-nginx')).toBe(false);
    expect(namePattern('*nginx').test('nginx-metrics')).toBe(false);
  });

  it('should read every other character literally', () => {
    expect(namePattern('a.b').test('a.b')).toBe(true);
    expect(namePattern('a.b').test('axb')).toBe(false);
    expect(namePattern('a+').test('aa')).toBe(false);
    expect(namePattern('a+').test('a+')).toBe(true);
    expect(namePattern('(a|b)?[c]$^\\').test('(a|b)?[c]$^\\')).toBe(true);
  });
});
