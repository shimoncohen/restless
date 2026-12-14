import { describe, it, expect } from 'vitest';
import { affected } from '../scripts/skills/lib/changed.mjs';

const known = { scenarios: ['httpbin', 'httpbin-get', 'pets'], suites: ['httpbin-mix'] };

describe('affected', () => {
  it('maps changed files to the scenarios, suites and profiles that exist', () => {
    const files = ['scenarios/pets/requests.js', 'scenarios/gone/manifest.yaml', 'scenarios/_suites/httpbin-mix.yaml', 'scenarios/_profiles/step.js', 'scenarios/_profiles/index.js', 'scenarios/_registry.js', 'README.md'];
    expect(affected(files, known)).toEqual({ all: false, scenarios: ['pets'], suites: ['httpbin-mix'], profiles: ['step'] });
  });

  it('affects every scenario when shared code changes', () => {
    for (const file of ['scenarios/_lib/context.js', 'scenarios/_schema/manifest.schema.json', 'scenarios/_profiles/smoke.js', 'scenarios/_profiles/_shared.js']) {
      expect(affected([file], known)).toMatchObject({ all: true, scenarios: ['httpbin', 'httpbin-get', 'pets'] });
    }
  });
});
