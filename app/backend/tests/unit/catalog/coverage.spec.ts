import { describe, it, expect } from 'vitest';
import { coverage } from '@src/catalog/models/coverage';
import type { Manifest } from '@src/scenarios/scenarioSource';

const endpoints = [
  { method: 'GET', path: '/pets' },
  { method: 'POST', path: '/pets' },
];

const manifest = (name: string, covers: { method: string; path: string }[], specHash?: string): Manifest => ({
  name,
  service: 'petstore',
  endpoints: covers,
  goals: {},
  ...(specHash === undefined ? {} : { specHash }),
});

describe('coverage', () => {
  it('should be ok when every endpoint is covered by a scenario of the current spec', () => {
    expect(coverage({ specHashes: ['h1'], endpoints }, [manifest('pets', endpoints, 'h1')])).toEqual({
      status: 'ok',
      missingCount: 0,
      scenarios: [{ name: 'pets', specHash: 'h1', status: 'ok' }],
      endpoints: [
        { status: 'ok', scenarios: ['pets'] },
        { status: 'ok', scenarios: ['pets'] },
      ],
    });
  });

  it('should be missing without scenarios, and count every endpoint as missing', () => {
    expect(coverage({ specHashes: ['h1'], endpoints }, [])).toMatchObject({ status: 'missing', missingCount: 2, scenarios: [] });
  });

  it('should be missing when an endpoint has no scenario', () => {
    const result = coverage({ specHashes: ['h1'], endpoints }, [manifest('list', [endpoints[0]!], 'h1')]);

    expect(result.status).toBe('missing');
    expect(result.endpoints.map((e) => e.status)).toEqual(['ok', 'missing']);
  });

  it('should be outdated when a scenario was generated from another spec, even with endpoints missing', () => {
    const result = coverage({ specHashes: ['h2'], endpoints }, [manifest('list', [endpoints[0]!], 'h1')]);

    expect(result.status).toBe('outdated');
    expect(result.scenarios[0]?.status).toBe('outdated');
    expect(result.endpoints.map((e) => e.status)).toEqual(['outdated', 'missing']);
  });

  it('should count an endpoint as ok when one of its scenarios is current', () => {
    const result = coverage({ specHashes: ['h2'], endpoints }, [manifest('old', endpoints, 'h1'), manifest('new', [endpoints[0]!], 'h2')]);

    expect(result.endpoints).toEqual([
      { status: 'ok', scenarios: ['old', 'new'] },
      { status: 'outdated', scenarios: ['old'] },
    ]);
  });

  it('should be outdated when any instance runs another spec version', () => {
    const result = coverage({ specHashes: ['h1', 'h2'], endpoints }, [manifest('pets', endpoints, 'h1')]);

    expect(result.status).toBe('outdated');
    expect(result.scenarios[0]?.status).toBe('outdated');
  });

  it('should never call a scenario without a spec hash outdated', () => {
    expect(coverage({ specHashes: ['h2'], endpoints }, [manifest('hand', endpoints)]).status).toBe('ok');
  });

  it('should be ok for an API without a spec once it has a scenario', () => {
    expect(coverage({ specHashes: [], endpoints: [] }, [manifest('curl', endpoints, 'h1')])).toMatchObject({ status: 'ok', missingCount: 0 });
  });
});
