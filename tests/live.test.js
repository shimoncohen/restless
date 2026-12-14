import { describe, it, expect, beforeEach } from 'vitest';
import { created } from './stubs/k6-metrics.js';
import { calls, responses } from './stubs/k6-http.js';
import { makeLive } from '../scenarios/_lib/live.js';
import { makeContext } from '../scenarios/_lib/context.js';

const run = { runId: 'r1', items: [{}, {}], targets: { s: 'http://s' } };

beforeEach(() => {
  created.clear();
  calls.length = 0;
  responses.length = 0;
  globalThis.__ENV = {};
});

const values = (name) => created.get(name).values;

describe('makeLive', () => {
  it('declares an untagged request Counter, duration Trend in time units and two Rates per item, plus the run-wide load_* four', () => {
    makeLive(run);
    expect([...created.keys()].sort()).toEqual(['item0_checks', 'item0_duration', 'item0_failed', 'item0_requests', 'item1_checks', 'item1_duration', 'item1_failed', 'item1_requests', 'load_checks', 'load_duration', 'load_failed', 'load_requests']);
    expect(created.get('load_duration').isTime).toBe(true);
    expect(created.get('item0_duration').isTime).toBe(true);
  });

  it('records a request on the entered item only, as its duration and whether it failed', () => {
    const live = makeLive(run);
    const ctx = makeContext(run, 's', {}, live);
    live.enter('item1');
    responses.push(200, 404, 0, 399, 400);
    for (let i = 0; i < 5; i++) ctx.get('/a');
    expect(values('item1_duration')).toEqual([12.5, 12.5, 12.5, 12.5, 12.5]);
    expect(values('item1_failed')).toEqual([false, true, true, false, true]);
    expect(values('item1_requests')).toEqual([1, 1, 1, 1, 1]);
    expect(values('item0_duration')).toEqual([]);
  });

  it('does not count an expected status as failed', () => {
    const live = makeLive(run);
    const ctx = makeContext(run, 's', {}, live).as('miss', [404]);
    live.enter('item0');
    responses.push(404, 500);
    ctx.get('/a');
    ctx.get('/a');
    expect(values('item0_failed')).toEqual([false, true]);
  });

  it('counts failures from the scenario classification for a classified item, not from the status', () => {
    const live = makeLive(run);
    const ctx = makeContext(run, 's', {}, live);
    live.enter('item0', true);
    responses.push(404, 500);
    ctx.get('/a');
    live.failure(false);
    ctx.get('/a');
    live.failure(true);
    expect(values('item0_failed')).toEqual([false, true]);
    expect(values('item0_requests')).toEqual([1, 1]);
  });

  it('records requests of every method a context sends', () => {
    const live = makeLive(run);
    const ctx = makeContext(run, 's', { writeEnabled: ['POST /x'] }, live);
    live.enter('item0');
    ctx.head('/a');
    ctx.send('POST', '/x', '{}');
    expect(values('item0_duration')).toHaveLength(2);
  });

  it('records nothing for a request made outside an item, such as setup and teardown', () => {
    const live = makeLive(run);
    const ctx = makeContext(run, 's', {}, live);
    ctx.get('/a');
    live.enter('item0');
    live.enter(undefined);
    ctx.get('/a');
    expect(values('item0_duration')).toEqual([]);
    for (const name of ['load_requests', 'load_duration', 'load_failed', 'load_checks']) expect(values(name)).toEqual([]);
  });

  it('records every load request, failure and check run-wide across items', () => {
    const live = makeLive(run);
    const ctx = makeContext(run, 's', {}, live);
    live.enter('item0');
    responses.push(200, 500);
    ctx.get('/a');
    ctx.get('/a');
    ctx.check(1, { one: (v) => v === 1, two: (v) => v === 2 });
    live.enter('item1', true);
    ctx.get('/a');
    live.failure(true);
    expect(values('load_requests')).toEqual([1, 1, 1]);
    expect(values('load_duration')).toEqual([12.5, 12.5, 12.5]);
    expect(values('load_failed')).toEqual([false, true, true]);
    expect(values('load_checks')).toEqual([true, false]);
  });

  it('records each check separately and returns whether all passed', () => {
    const live = makeLive(run);
    const ctx = makeContext(run, 's', {}, live);
    live.enter('item0');
    const ok = ctx.check(5, { 'is 5': (v) => v === 5, 'is 6': (v) => v === 6 });
    expect(ok).toBe(false);
    expect(values('item0_checks')).toEqual([true, false]);
  });
});

describe('makeContext without live recording', () => {
  it('still checks and sends', () => {
    const ctx = makeContext(run, 's', {});
    expect(ctx.check(1, { one: (v) => v === 1 })).toBe(true);
    ctx.get('/a');
    expect(calls).toHaveLength(1);
  });

  it('names the entered item only until it is left', () => {
    const live = makeLive(run);
    expect(live.item()).toBeUndefined();
    live.enter('item0');
    expect(live.item()).toBe('item0');
    live.enter(undefined);
    expect(live.item()).toBeUndefined();
  });
});
