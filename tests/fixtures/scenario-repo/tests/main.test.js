import { describe, it, expect, vi } from 'vitest';
import { calls } from 'k6/http';
import exec from 'k6/execution';

const run = {
  runId: 'r1',
  items: [{ scenario: 'fixture-get', profile: 'smoke', rate: 1, durationSec: 5 }],
  targets: { 'fixture-get': 'http://f' },
  safety: { errorRate: 0.5, p99Ms: 1000 },
};
globalThis.__ENV = { RESTLESS_RUN: JSON.stringify(run) };
const main = await import('../scenarios/_lib/main.js');

describe('fixture-get through _lib/main.js', () => {
  it('sends a request to the target', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.1);
    exec.scenario.name = 'item0';
    main.iterate({ 'fixture-get': {} });
    expect(calls.length).toBeGreaterThan(0);
  });
});
