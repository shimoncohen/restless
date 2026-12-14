import { describe, it, expect, vi } from 'vitest';
import exec from './stubs/k6-execution.js';
import { created } from './stubs/k6-metrics.js';

vi.mock('../scenarios/_registry.js', () => ({
  registry: {
    fake: {
      manifest: { name: 'fake', endpoints: [{ method: 'GET', path: '/a' }], goals: {} },
      module: {
        iterate(ctx) {
          ctx.get('/a');
          ctx.check(1, { ok: () => true });
        },
        teardown(ctx) {
          ctx.get('/t');
          ctx.check(1, { ok: () => true });
        },
      },
    },
  },
}));

const run = {
  runId: 'r1',
  items: [{ scenario: 'fake', profile: 'smoke', rate: 1, durationSec: 5 }],
  targets: { fake: 'http://f' },
  safety: { errorRate: 0.5, p99Ms: 1000 },
};

globalThis.__ENV = { RESTLESS_RUN: JSON.stringify(run) };
const main = await import('../scenarios/_lib/main.js');

describe('main.js live numbers', () => {
  it('credits requests and checks to the item that ran, and not to what the VU does after the iteration', async () => {
    exec.scenario.name = 'item0';

    main.iterate({ fake: {} });
    main.teardown({ fake: {} });

    expect(created.get('item0_duration').values).toHaveLength(1);
    expect(created.get('item0_checks').values).toHaveLength(1);
  });
});
