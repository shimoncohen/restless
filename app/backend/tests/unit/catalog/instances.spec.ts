import { describe, it, expect } from 'vitest';
import { isCurrent, newestVersion, type VersionedInstance } from '@src/catalog/models/instances';

const at = (iso: string): Date => new Date(`2026-11-17T${iso}Z`);
const scans = new Map([['team-a', at('10:00:00')]]);

const instance = (
  name: string,
  namespace: string | null,
  lastSeen: string,
  specHash: string | null,
  firstSeen: string | null
): VersionedInstance => ({
  name,
  namespace,
  lastSeenAt: at(lastSeen),
  specHash,
  specFirstSeenAt: firstSeen === null ? null : at(firstSeen),
});

describe('isCurrent', () => {
  it('should count an instance seen by the last scan of its namespace, and not one seen before it', () => {
    expect(isCurrent(instance('team-a/x', 'team-a', '10:00:00', null, null), ['team-a'], scans)).toBe(true);
    expect(isCurrent(instance('team-a/x', 'team-a', '09:59:59', null, null), ['team-a'], scans)).toBe(false);
  });

  it('should always count a manual instance', () => {
    expect(isCurrent(instance('manual', null, '01:00:00', null, null), [], scans)).toBe(true);
  });

  it('should count an instance of a namespace never listed successfully, and not one of a namespace no longer scanned', () => {
    expect(isCurrent(instance('team-b/x', 'team-b', '01:00:00', null, null), ['team-a', 'team-b'], scans)).toBe(true);
    expect(isCurrent(instance('team-a/x', 'team-a', '11:00:00', null, null), ['team-b'], scans)).toBe(false);
  });
});

describe('newestVersion', () => {
  const old = instance('team-a/old', 'team-a', '10:00:00', 'h1', '08:00:00');
  const gone = instance('team-a/gone', 'team-a', '09:00:00', 'h2', '09:00:00');
  const bare = instance('team-a/bare', 'team-a', '10:00:00', null, null);

  it('should pick the version first seen last among the current instances with a spec', () => {
    expect(newestVersion([old, gone, bare], (i) => i !== gone)).toBe(old);
    expect(newestVersion([old, gone, bare], () => true)).toBe(gone);
  });

  it('should fall back to all instances when none is current, and give nothing without a spec', () => {
    expect(newestVersion([old, gone], () => false)).toBe(gone);
    expect(newestVersion([bare], () => true)).toBeUndefined();
  });
});
