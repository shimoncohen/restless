/* eslint-disable @typescript-eslint/naming-convention */
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveRelay, type LiveMessage } from '@src/live/models/liveRelay';

const AGGREGATES = { counter: ['count', 'rate'], gauge: ['value'], rate: ['rate'], trend: ['avg', 'max', 'med', 'min', 'p(90)', 'p(95)', 'p(99)'] };
const event = (id: number, name: string, data: unknown): string => `id: ${id}\ndata: ${JSON.stringify(data)}\nevent: ${name}\n\n`;
const PREAMBLE =
  event(1, 'param', { period: 2000, aggregates: AGGREGATES }) +
  event(2, 'metric', {
    load_checks: { type: 'rate' },
    load_duration: { type: 'trend' },
    load_failed: { type: 'rate' },
    load_requests: { type: 'counter' },
    time: { type: 'gauge' },
  });
const snapshot = (at: number, requests: number, p95 = 5): string =>
  event(3, 'snapshot', [[1], [1, 9, 2, 0.5, 4, p95, 6], [0], [requests, requests / 2], [at]]);
const STOP = event(9, 'stop', [[0]]);

class FakeStream {
  public returned = false;
  private readonly queue: (string | Error | null)[] = [];
  private wake: (() => void) | undefined;

  public constructor(public readonly signalled: AbortSignal) {}

  public feed(item: string | Error | null): void {
    this.queue.push(item);
    this.wake?.();
  }

  public async *iterate(): AsyncGenerator<string> {
    try {
      for (;;) {
        while (this.queue.length === 0) await new Promise<void>((resolve) => (this.wake = resolve));
        const item = this.queue.shift() as string | Error | null;
        if (item === null) return;
        if (item instanceof Error) throw item;
        yield item;
      }
    } finally {
      this.returned = true;
    }
  }
}

const flushPromises = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('LiveRelay', () => {
  let relay: LiveRelay;
  let streams: Map<string, FakeStream[]>;
  let opened: string[];
  let messages: LiveMessage[];

  const stream = (ip: string, n = 0): FakeStream => streams.get(ip)?.[n] as FakeStream;
  const windows = (): { at: number; item: number | null; requests: number; pods: number }[] =>
    messages.flatMap((m) =>
      m.type === 'window' ? [{ at: m.window.at, item: m.window.item, requests: m.window.requests, pods: m.window.pods }] : []
    );

  beforeEach(() => {
    vi.useFakeTimers();
    streams = new Map();
    opened = [];
    messages = [];
    relay = new LiveRelay(pino({ enabled: false }));
    relay.opener = (url, signal) => {
      opened.push(url);
      const ip = new URL(url).hostname;
      const fake = new FakeStream(signal);
      streams.set(ip, [...(streams.get(ip) ?? []), fake]);
      return fake.iterate();
    };
    relay.subscribe('r1', (m) => messages.push(m));
  });

  afterEach(() => {
    relay.close();
    vi.useRealTimers();
  });

  it('should open the dashboard stream of each running pod once', async () => {
    relay.track('r1', [
      { index: 0, ip: '10.0.0.1' },
      { index: 1, ip: '10.0.0.2' },
    ]);
    relay.track('r1', [
      { index: 0, ip: '10.0.0.1' },
      { index: 1, ip: '10.0.0.2' },
    ]);
    await flushPromises();

    expect(opened).toEqual(['http://10.0.0.1:5665/events', 'http://10.0.0.2:5665/events']);
  });

  it('should merge the windows of two pods into one window per period, as soon as both have reported', async () => {
    relay.track('r1', [
      { index: 0, ip: 'a' },
      { index: 1, ip: 'b' },
    ]);
    await flushPromises();
    stream('a').feed(PREAMBLE + snapshot(2000, 10));
    await flushPromises();

    expect(windows()).toEqual([]);

    stream('b').feed(PREAMBLE + snapshot(2100, 30));
    await flushPromises();

    expect(windows()).toEqual([{ at: 2000, item: null, requests: 40, pods: 2 }]);
    expect(relay.snapshot('r1').windows).toHaveLength(1);
  });

  it('should give a subscriber the history first and then the new windows', async () => {
    relay.track('r1', [{ index: 0, ip: 'a' }]);
    await flushPromises();
    stream('a').feed(PREAMBLE + snapshot(2000, 10));
    await flushPromises();
    const late: LiveMessage[] = [];

    const history = relay.snapshot('r1').windows;
    relay.subscribe('r1', (m) => late.push(m));
    stream('a').feed(snapshot(4000, 20));
    await flushPromises();

    expect(history.map((w) => w.requests)).toEqual([10]);
    expect(late.map((m) => (m.type === 'window' ? m.window.requests : m.type))).toEqual([20]);
  });

  it('should leave a pod that is slow out of a window after a few seconds', async () => {
    relay.track('r1', [
      { index: 0, ip: 'a' },
      { index: 1, ip: 'b' },
    ]);
    await flushPromises();
    stream('a').feed(PREAMBLE + snapshot(2000, 10));
    await flushPromises();

    await vi.advanceTimersByTimeAsync(3500);

    expect(windows()).toEqual([{ at: 2000, item: null, requests: 10, pods: 1 }]);
  });

  it('should skip a window that arrives after its period was emitted', async () => {
    relay.track('r1', [
      { index: 0, ip: 'a' },
      { index: 1, ip: 'b' },
    ]);
    await flushPromises();
    stream('a').feed(PREAMBLE + snapshot(2000, 10));
    await vi.advanceTimersByTimeAsync(3500);
    stream('b').feed(PREAMBLE + snapshot(2000, 99));
    await flushPromises();

    expect(windows()).toHaveLength(1);
  });

  it.each([980, 1020])('should lose no window of a pod that starts %i ms after another', async (offset) => {
    relay.track('r1', [
      { index: 0, ip: 'a' },
      { index: 1, ip: 'b' },
    ]);
    await flushPromises();
    stream('a').feed(PREAMBLE + snapshot(2000, 1) + snapshot(4000, 2) + snapshot(6000, 4));
    stream('b').feed(PREAMBLE + snapshot(2000 + offset, 10) + snapshot(4000 + offset, 20) + snapshot(6000 + offset, 40));
    await flushPromises();
    await vi.advanceTimersByTimeAsync(3500);

    expect(windows().reduce((sum, w) => sum + w.requests, 0)).toBe(77);
    expect(windows().filter((w) => w.pods === 2).length).toBeGreaterThanOrEqual(2);
  });

  it("should keep pairing the windows of two pods when one pod's windows arrive a little late each time", async () => {
    relay.track('r1', [
      { index: 0, ip: 'a' },
      { index: 1, ip: 'b' },
    ]);
    await flushPromises();
    stream('a').feed(PREAMBLE + snapshot(2990, 1) + snapshot(5000, 2) + snapshot(7010, 4));
    stream('b').feed(PREAMBLE + snapshot(2000, 10) + snapshot(4000, 20) + snapshot(6000, 40));
    await flushPromises();
    await vi.advanceTimersByTimeAsync(3500);

    expect(windows().map((w) => [w.requests, w.pods])).toEqual([
      [11, 2],
      [22, 2],
      [44, 2],
    ]);
  });

  it('should report a pod it cannot reach, retry every 5 seconds and clear the message once it connects', async () => {
    relay.track('r1', [{ index: 0, ip: 'a' }]);
    await flushPromises();
    stream('a').feed(new Error('connect ECONNREFUSED'));
    await flushPromises();

    expect(messages).toContainEqual({ type: 'status', pod: 0, message: 'Live numbers unavailable for pod 0: connect ECONNREFUSED' });
    expect(streams.get('a')).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(5000);

    expect(streams.get('a')).toHaveLength(2);

    stream('a', 1).feed(PREAMBLE + snapshot(2000, 10));
    await flushPromises();

    expect(messages.filter((m) => m.type === 'status').at(-1)).toEqual({ type: 'status', pod: 0, message: null });
    expect(relay.snapshot('r1').statuses.size).toBe(0);
  });

  it('should close a pod stream on its stop event and not reconnect', async () => {
    relay.track('r1', [{ index: 0, ip: 'a' }]);
    await flushPromises();
    stream('a').feed(PREAMBLE + snapshot(2000, 10) + STOP);
    await flushPromises();
    await vi.advanceTimersByTimeAsync(20_000);

    expect(stream('a').returned).toBe(true);
    expect(stream('a').signalled.aborted).toBe(true);
    expect(streams.get('a')).toHaveLength(1);
    expect(windows()).toEqual([{ at: 2000, item: null, requests: 10, pods: 1 }]);
  });

  it('should survive a closed stream whose cleanup fails because it was aborted', async () => {
    relay.opener = (_url, signal) => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => Promise.resolve({ done: false, value: PREAMBLE + snapshot(2000, 10) + STOP }),
        return: async () =>
          signal.aborted
            ? Promise.reject(new DOMException('This operation was aborted', 'AbortError'))
            : Promise.resolve({ done: true, value: undefined }),
      }),
    });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);

    relay.track('r1', [{ index: 0, ip: 'a' }]);
    await flushPromises();
    await vi.advanceTimersByTimeAsync(0);
    process.off('unhandledRejection', unhandled);

    expect(unhandled).not.toHaveBeenCalled();
    expect(windows()).toHaveLength(1);
  });

  it('should not count a pod twice when a closed stream reconnects and replays its history', async () => {
    relay.track('r1', [{ index: 0, ip: 'a' }]);
    await flushPromises();
    stream('a').feed(PREAMBLE + snapshot(2000, 10));
    stream('a').feed(null);
    await flushPromises();
    await vi.advanceTimersByTimeAsync(5000);
    stream('a', 1).feed(PREAMBLE + snapshot(2000, 10) + snapshot(4000, 20));
    await flushPromises();

    expect(windows().map((w) => [w.at, w.requests])).toEqual([
      [2000, 10],
      [4000, 20],
    ]);
  });

  it('should stop retrying a pod that is no longer running', async () => {
    relay.track('r1', [{ index: 0, ip: 'a' }]);
    await flushPromises();
    stream('a').feed(null);
    await flushPromises();
    relay.track('r1', []);
    await vi.advanceTimersByTimeAsync(20_000);

    expect(streams.get('a')).toHaveLength(1);
  });

  it('should reopen the stream of a pod that was missing from one listing and is running again', async () => {
    relay.track('r1', [{ index: 0, ip: 'a' }]);
    await flushPromises();
    stream('a').feed(PREAMBLE + snapshot(2000, 10));
    await flushPromises();
    relay.track('r1', []);
    await flushPromises();

    expect(stream('a').signalled.aborted).toBe(true);

    relay.track('r1', [{ index: 0, ip: 'a' }]);
    await flushPromises();
    stream('a', 1).feed(PREAMBLE + snapshot(2000, 10) + snapshot(4000, 20));
    await flushPromises();

    expect(streams.get('a')).toHaveLength(2);
    expect(windows().map((w) => [w.at, w.requests])).toEqual([
      [2000, 10],
      [4000, 20],
    ]);
  });

  it('should not reopen a pod that sent its stop event', async () => {
    relay.track('r1', [{ index: 0, ip: 'a' }]);
    await flushPromises();
    stream('a').feed(PREAMBLE + snapshot(2000, 10) + STOP);
    await flushPromises();
    relay.track('r1', [{ index: 0, ip: 'a' }]);
    await flushPromises();

    expect(streams.get('a')).toHaveLength(1);
  });

  it('should report a pod that is connected but silent for 10 seconds, and retry it', async () => {
    relay.track('r1', [{ index: 0, ip: 'a' }]);
    await flushPromises();
    stream('a').feed(PREAMBLE + snapshot(2000, 10));
    await flushPromises();

    await vi.advanceTimersByTimeAsync(9000);

    expect(messages.filter((m) => m.type === 'status')).toEqual([]);

    await vi.advanceTimersByTimeAsync(1500);

    expect(messages.filter((m) => m.type === 'status')).toEqual([
      { type: 'status', pod: 0, message: 'Live numbers unavailable for pod 0: no data for 10 seconds' },
    ]);
    expect(stream('a').signalled.aborted).toBe(true);

    await vi.advanceTimersByTimeAsync(5000);

    expect(streams.get('a')).toHaveLength(2);
  });

  it('should keep a pod that sends data at least every 10 seconds', async () => {
    relay.track('r1', [{ index: 0, ip: 'a' }]);
    await flushPromises();
    for (let at = 2000; at <= 30_000; at += 2000) {
      stream('a').feed(at === 2000 ? PREAMBLE + snapshot(at, 10) : snapshot(at, 10));
      await vi.advanceTimersByTimeAsync(2000);
    }

    expect(messages.filter((m) => m.type === 'status')).toEqual([]);
    expect(streams.get('a')).toHaveLength(1);
  });

  it('should send end, emit what is left and close the streams when the run leaves running', async () => {
    relay.track('r1', [
      { index: 0, ip: 'a' },
      { index: 1, ip: 'b' },
    ]);
    await flushPromises();
    stream('a').feed(PREAMBLE + snapshot(2000, 10));
    await flushPromises();

    relay.sync(new Set());

    expect(windows()).toEqual([{ at: 2000, item: null, requests: 10, pods: 1 }]);
    expect(messages.at(-1)).toEqual({ type: 'end' });
    expect(stream('a').signalled.aborted).toBe(true);
    expect(relay.snapshot('r1').ended).toBe(true);
  });

  it('should keep a run that is still active when syncing', () => {
    relay.track('r1', [{ index: 0, ip: 'a' }]);
    relay.sync(new Set(['r1']));

    expect(relay.snapshot('r1').ended).toBe(false);
  });

  it('should keep the history for 10 minutes after the run ends, then drop it', async () => {
    relay.track('r1', [{ index: 0, ip: 'a' }]);
    await flushPromises();
    stream('a').feed(PREAMBLE + snapshot(2000, 10));
    await flushPromises();
    relay.finish('r1');

    await vi.advanceTimersByTimeAsync(599_000);

    expect(relay.snapshot('r1').windows).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(2000);

    expect(relay.snapshot('r1')).toEqual({ windows: [], statuses: new Map(), ended: false });
  });

  it('should tell a listener of every run its windows and its end, with the run id', async () => {
    const seen: [string, string][] = [];
    relay.listen((runId, m) => seen.push([runId, m.type]));
    relay.track('r1', [{ index: 0, ip: 'a' }]);
    await flushPromises();
    stream('a').feed(PREAMBLE + snapshot(2000, 10));
    await flushPromises();
    relay.finish('r1');

    expect(seen).toEqual([
      ['r1', 'window'],
      ['r1', 'end'],
    ]);
  });

  it('should stop telling a listener that unsubscribed', async () => {
    const seen: string[] = [];
    const unlisten = relay.listen((_, m) => seen.push(m.type));
    unlisten();
    relay.track('r1', [{ index: 0, ip: 'a' }]);
    await flushPromises();
    stream('a').feed(PREAMBLE + snapshot(2000, 10));
    await flushPromises();

    expect(seen).toEqual([]);
  });

  it('should keep one failing subscriber from stopping the others', async () => {
    relay.subscribe('r1', () => {
      throw new Error('socket closed');
    });
    relay.track('r1', [{ index: 0, ip: 'a' }]);
    await flushPromises();
    stream('a').feed(PREAMBLE + snapshot(2000, 10));
    await flushPromises();

    expect(windows()).toHaveLength(1);
  });
});
