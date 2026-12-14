import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';

describe('smoke-run.mjs', () => {
  it('exits 1 with a clear message when the backend is unreachable', () => {
    const script = new URL('../scripts/skills/smoke-run.mjs', import.meta.url).pathname;
    const res = spawnSync('node', [script, '--scenario', 'x', '--backend', 'http://127.0.0.1:1'], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/cannot reach the backend/);
    expect(res.stderr).not.toMatch(/\n\s+at /);
  });
});
