import { describe, it, expect } from 'vitest';
import { calls } from 'k6/http';
import { calls as viaPath } from './stubs/k6-http.js';

describe('the k6 stubs', () => {
  it('are the same module by name and by ./stubs path', () => {
    expect(viaPath).toBe(calls);
  });
});
