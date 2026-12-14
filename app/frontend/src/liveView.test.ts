import { describe, expect, it } from 'vitest';
import type { LiveWindow } from './api';
import { applyEvent, connectionMessage, initialLive, liveScopes, loadElapsedSec, loadStartedAt, progressMessage, unavailableMessages } from './liveView';

const win = (over: Partial<LiveWindow>): LiveWindow => ({ at: 1000, item: null, requests: 20, failed: 2, rate: 10, p95Ms: 50, p99Ms: 90, checksRate: null, pods: 2, ...over });

describe('applyEvent', () => {
  it('should replace the windows with the history the stream opens with', () => {
    const first = applyEvent(initialLive, { type: 'window', data: win({ at: 1 }) });
    const got = applyEvent(first, { type: 'windows', data: [win({ at: 5 }), win({ at: 7 })] });

    expect(got.windows.map((w) => w.at)).toEqual([5, 7]);
  });

  it('should append a window', () => {
    const got = applyEvent(applyEvent(initialLive, { type: 'window', data: win({ at: 1 }) }), { type: 'window', data: win({ at: 3, item: 0 }) });

    expect(got.windows.map((w) => w.at)).toEqual([1, 3]);
  });

  it('should note a pod as unavailable and clear it when it is back', () => {
    const down = applyEvent(initialLive, { type: 'status', data: { pod: 1, message: 'connection refused' } });
    const back = applyEvent(down, { type: 'status', data: { pod: 1, message: null } });

    expect(unavailableMessages(down)).toEqual(['Live numbers unavailable for pod 1: connection refused']);
    expect(unavailableMessages(back)).toEqual([]);
  });

  it('should list unavailable pods in pod order', () => {
    const got = applyEvent(applyEvent(initialLive, { type: 'status', data: { pod: 2, message: 'b' } }), { type: 'status', data: { pod: 0, message: 'a' } });

    expect(unavailableMessages(got)).toEqual(['Live numbers unavailable for pod 0: a', 'Live numbers unavailable for pod 2: b']);
  });

  it('should be reconnecting after an error until the stream opens again', () => {
    const lost = applyEvent(initialLive, { type: 'error' });

    expect(lost.reconnecting).toBe(true);
    expect(applyEvent(lost, { type: 'open' }).reconnecting).toBe(false);
  });

  it('should be ended, and not reconnecting, once the end event came', () => {
    const got = applyEvent(applyEvent(initialLive, { type: 'error' }), { type: 'end' });

    expect(got.ended).toBe(true);
    expect(got.reconnecting).toBe(false);
  });

  it('should keep a bounded number of windows per scope, so one item does not push out another', () => {
    let state = applyEvent(initialLive, { type: 'window', data: win({ at: 0, item: 1 }) });
    for (let i = 1; i <= 6000; i++) state = applyEvent(state, { type: 'window', data: win({ at: i, item: 0 }) });

    expect(state.windows.filter((w) => w.item === 0).length).toBe(5000);
    expect(state.windows.filter((w) => w.item === 0).at(-1)?.at).toBe(6000);
    expect(state.windows.filter((w) => w.item === 1).length).toBe(1);
  });

  it('should keep a bounded number of windows from the history too', () => {
    const history = Array.from({ length: 6000 }, (_, i) => win({ at: i }));

    expect(applyEvent(initialLive, { type: 'windows', data: history }).windows.length).toBe(5000);
  });

  it('should say the numbers are unavailable once the connection is closed for good, not reconnecting', () => {
    const got = applyEvent(applyEvent(initialLive, { type: 'error' }), { type: 'closed' });

    expect(got.reconnecting).toBe(false);
    expect(got.closed).toBe(true);
    expect(connectionMessage(got)).toBe('Live numbers unavailable: the connection to the backend was closed');
  });

  it('should word the connection states', () => {
    expect(connectionMessage(initialLive)).toBeUndefined();
    expect(connectionMessage(applyEvent(initialLive, { type: 'error' }))).toBe('Live numbers lost the connection, reconnecting…');
  });
});

describe('liveScopes', () => {
  it('should give no scopes before any window', () => {
    expect(liveScopes(initialLive)).toEqual([]);
  });

  it('should take the current values from the latest window and the error share from failed over requests', () => {
    const state = applyEvent(initialLive, { type: 'windows', data: [win({ at: 1000, rate: 5 }), win({ at: 3000, rate: 10, requests: 20, failed: 5, p95Ms: 70, p99Ms: 120 })] });
    const overall = liveScopes(state)[0]!;

    expect(overall.item).toBeNull();
    expect(overall.current).toEqual({ rate: 10, errorPct: 25, p95Ms: 70, p99Ms: 120 });
  });

  it('should have no error share for a window with no requests', () => {
    const scope = liveScopes(applyEvent(initialLive, { type: 'window', data: win({ requests: 0, failed: 0, p95Ms: null, p99Ms: null }) }))[0]!;

    expect(scope.current).toEqual({ rate: 10, errorPct: null, p95Ms: null, p99Ms: null });
  });

  it('should build the chart series in time order', () => {
    const state = applyEvent(initialLive, { type: 'windows', data: [win({ at: 1000, rate: 5, failed: 0 }), win({ at: 3000, rate: 10, failed: 10 })] });
    const scope = liveScopes(state)[0]!;

    expect(scope.times.map((t) => t.getTime())).toEqual([1000, 3000]);
    expect(scope.rate).toEqual([5, 10]);
    expect(scope.errorPct).toEqual([0, 50]);
    expect(scope.p95Ms).toEqual([50, 50]);
    expect(scope.p99Ms).toEqual([90, 90]);
  });

  it('should split the whole run and each item, the whole run first', () => {
    const state = applyEvent(initialLive, {
      type: 'windows',
      data: [win({ item: 1, rate: 3 }), win({ item: null, rate: 8 }), win({ item: 0, rate: 5 })],
    });

    expect(liveScopes(state).map((s) => [s.item, s.current.rate])).toEqual([
      [null, 8],
      [0, 5],
      [1, 3],
    ]);
  });
});

describe('load start', () => {
  const live = (...windows: LiveWindow[]) => ({ ...initialLive, windows });

  it('should be undefined while only run-wide windows or empty item windows exist', () => {
    expect(loadStartedAt(live())).toBeUndefined();
    expect(loadStartedAt(live(win({ item: null, at: 1000 })))).toBeUndefined();
    expect(loadStartedAt(live(win({ item: 0, requests: 0 })))).toBeUndefined();
    expect(loadElapsedSec(live(), 60, 99_000)).toBeUndefined();
  });

  it('should start at the earliest item window with requests', () => {
    expect(loadStartedAt(live(win({ item: 1, at: 7000 }), win({ item: 0, at: 5000 }), win({ item: 0, at: 3000, requests: 0 })))).toBe(5000);
  });

  it('should count elapsed seconds from the load start and cap them at the total', () => {
    const state = live(win({ item: 0, at: 10_000 }));

    expect(loadElapsedSec(state, 60, 25_000)).toBe(15);
    expect(loadElapsedSec(state, 60, 500_000)).toBe(60);
    expect(loadElapsedSec(state, 60, 5000)).toBe(0);
  });
});

describe('progressMessage', () => {
  it('should say the pods are starting before the run is running', () => {
    expect(progressMessage('starting', undefined, 60)).toBe('Starting the pods…');
  });

  it('should say the pods are setting up while no load window has come in', () => {
    expect(progressMessage('running', undefined, 60)).toBe('Setting up: the pods are checking their inputs before the load starts.');
  });

  it('should show the load time while the load runs', () => {
    expect(progressMessage('running', 15, 60)).toBe('15s of 1m 0s');
  });

  it('should say the pods are finishing once the load has run its full duration', () => {
    expect(progressMessage('running', 60, 60)).toBe('The load is done. The pods are finishing up…');
  });
});
