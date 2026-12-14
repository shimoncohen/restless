import { describe, expect, it } from 'vitest';
import { loadedFor } from './hooks';

describe('loadedFor', () => {
  it('should return the state of the same key', () => {
    expect(loadedFor({ key: 'dev', data: [1], error: 'late' }, 'dev')).toEqual({ data: [1], error: 'late' });
  });

  it('should return nothing for the state of another key', () => {
    expect(loadedFor({ key: 'dev', data: [1], error: 'late' }, 'qa')).toEqual({ data: undefined, error: undefined });
  });
});
