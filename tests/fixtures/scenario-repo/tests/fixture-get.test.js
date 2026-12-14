import { describe, it, expect } from 'vitest';
import { iterate } from '../scenarios/fixture-get/requests.js';

describe('fixture-get', () => {
  it('requests /get or /uuid', () => {
    const paths = [];
    iterate({ get: (path) => (paths.push(path), { status: 200, json: () => 'x' }), check: () => true });
    expect(['/get', '/uuid']).toContain(paths[0]);
  });
});
