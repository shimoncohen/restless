import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveController } from '@src/live/controllers/liveController';
import type { LiveRelay } from '@src/live/models/liveRelay';
import type { RunManager } from '@src/runs/models/runManager';

type Args = Parameters<LiveController['getRunLive']>;

class FakeResponse extends EventEmitter {
  public destroyed = false;
  public readonly written: string[] = [];
  public ended = false;
  public writeHead = vi.fn();
  public write = (chunk: string): boolean => {
    this.written.push(chunk);

    return true;
  };

  public end = (): void => {
    this.ended = true;
  };
}

describe('LiveController', () => {
  let res: FakeResponse;
  let unsubscribe: ReturnType<typeof vi.fn>;
  let subscribe: ReturnType<typeof vi.fn>;
  let snapshot: ReturnType<typeof vi.fn>;
  let state: string;
  let releaseRun: () => void;

  const open = async (): Promise<void> => {
    const runs = {
      getRun: vi.fn(async () => {
        await new Promise<void>((resolve) => (releaseRun = resolve));

        return { state };
      }),
    } as unknown as RunManager;
    const controller = new LiveController(runs, { subscribe, snapshot } as unknown as LiveRelay);
    const next = vi.fn();
    const pending = controller.getRunLive(...([{ params: { runId: 'r1' } }, res, next] as unknown as Args)) as unknown as Promise<void>;
    await Promise.resolve();
    releaseRun();
    await pending;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    res = new FakeResponse();
    unsubscribe = vi.fn();
    subscribe = vi.fn(() => unsubscribe);
    snapshot = vi.fn(() => ({ windows: [], statuses: new Map(), ended: false }));
    state = 'running';
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should drop its relay listener and keepalive timer when the client disconnects', async () => {
    await open();

    expect(vi.getTimerCount()).toBe(1);

    res.emit('close');

    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('should neither subscribe nor start a timer for a client that disconnected while the run was read', async () => {
    const runs = { getRun: vi.fn().mockResolvedValue({ state: 'running' }) } as unknown as RunManager;
    const controller = new LiveController(runs, { subscribe, snapshot } as unknown as LiveRelay);
    res.destroyed = true;

    await (controller.getRunLive(...([{ params: { runId: 'r1' } }, res, vi.fn()] as unknown as Args)) as unknown as Promise<void>);

    expect(subscribe).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(res.written).toEqual([]);
  });

  it('should send end and close at once when the relay says the run ended after the database said it was active', async () => {
    snapshot.mockReturnValue({ windows: [], statuses: new Map(), ended: true });

    await open();

    expect(res.written.at(-1)).toBe('event: end\ndata: {}\n\n');
    expect(res.ended).toBe(true);
    expect(subscribe).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
