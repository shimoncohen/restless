import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { runMigrations, type Spawner } from '@src/db/migrate';

const fixture = path.resolve('tests/fixtures/app.test.yaml');
const envWith = (password: string, config?: string): NodeJS.ProcessEnv => ({ ['RESTLESS_APP_CONFIG']: config, ['RESTLESS_DB_PASSWORD']: password });

describe('runMigrations', () => {
  it('should run prisma migrate deploy against the encoded database URL and the schema next to it', () => {
    const spawn = vi.fn<Spawner>().mockReturnValue({ status: 0, signal: null });

    const code = runMigrations(envWith('p@ss/word', fixture), spawn, vi.fn());

    expect(code).toBe(0);

    const [args, env] = spawn.mock.calls[0]!;

    expect(args.slice(1, 4)).toEqual(['migrate', 'deploy', '--schema']);
    expect(args[4]).toMatch(/prisma[/\\]schema\.prisma$/);
    expect(existsSync(args[4]!)).toBe(true);
    expect(env.DATABASE_URL).toBe('postgresql://postgres:p%40ss%2Fword@localhost:62432/restless?schema=restless');
  });

  it('should exit with the code prisma exits with', () => {
    const code = runMigrations(envWith('x', fixture), () => ({ status: 3, signal: null }), vi.fn());

    expect(code).toBe(3);
  });

  it('should log the cause and exit non-zero when prisma cannot start', () => {
    const log = vi.fn();

    const code = runMigrations(envWith('x', fixture), () => ({ status: null, signal: null, error: new Error('spawn ENOENT') }), log);

    expect(code).toBe(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('spawn ENOENT'));
  });

  it('should log the signal and exit non-zero when prisma is killed', () => {
    const log = vi.fn();

    const code = runMigrations(envWith('x', fixture), () => ({ status: null, signal: 'SIGKILL' }), log);

    expect(code).toBe(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('SIGKILL'));
  });

  it('should exit non-zero with the loader message when the config is missing', () => {
    const spawn = vi.fn<Spawner>();
    const log = vi.fn();

    const code = runMigrations(envWith('x'), spawn, log);

    expect(code).not.toBe(0);
    expect(spawn).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('RESTLESS_APP_CONFIG is not set'));
  });
});
