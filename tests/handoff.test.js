import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handoffFromEnv, setupOnce, teardownOnce } from '../scenarios/_lib/handoff.js';

const BASE = 'http://restless.test/runs/r1/pods';

// Answers "METHOD url" from a queue per route (the last answer repeats); sleep moves a fake clock.
function stubBackend(routes) {
  let clock = 0;
  const calls = [];
  const answer = (method, url, body, params) => {
    calls.push({ key: `${method} ${url}`, body: body === undefined ? undefined : JSON.parse(body), auth: params.headers.Authorization, timeout: params.timeout, at: clock });
    const queue = routes[`${method} ${url}`];
    if (!queue) return { status: 404, body: '{"message":"Not Found"}' };
    const [status, json] = queue.length > 1 ? queue.shift() : queue[0];
    return { status, body: json === undefined ? '' : JSON.stringify(json) };
  };
  return {
    calls,
    elapsedSec: () => clock / 1000,
    deps: {
      http: { get: (url, params) => answer('GET', url, undefined, params), post: (url, body, params) => answer('POST', url, body, params) },
      sleep: (sec) => {
        clock += sec * 1000;
      },
      now: () => clock,
    },
  };
}

const env = (pod, pods = 2) => ({
  RESTLESS_BACKEND_URL: 'http://restless.test',
  RESTLESS_RUN_ID: 'r1',
  RESTLESS_UPLOAD_TOKEN: 'tok',
  JOB_COMPLETION_INDEX: String(pod),
  RESTLESS_POD_COUNT: String(pods),
  RESTLESS_START_GRACE_SEC: '20',
  RESTLESS_TERMINATION_GRACE_SEC: '30',
});

let warn;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('handoffFromEnv', () => {
  it('is null without a backend, so local runs behave as before', () => {
    expect(handoffFromEnv({ RESTLESS_POD_COUNT: '2' }, stubBackend({}).deps)).toBeNull();
  });

  it('refuses a missing or non-positive grace when a backend is set', () => {
    const deps = stubBackend({}).deps;
    expect(() => handoffFromEnv({ ...env(0), RESTLESS_START_GRACE_SEC: undefined }, deps)).toThrow('RESTLESS_START_GRACE_SEC must be a positive number of seconds');
    expect(() => handoffFromEnv({ ...env(0), RESTLESS_TERMINATION_GRACE_SEC: '0' }, deps)).toThrow('RESTLESS_TERMINATION_GRACE_SEC must be a positive number of seconds');
    expect(() => handoffFromEnv({ ...env(0), RESTLESS_START_GRACE_SEC: 'abc' }, deps)).toThrow('RESTLESS_START_GRACE_SEC');
  });

  it('gives every request a 5 s timeout', () => {
    const b = stubBackend({ [`GET ${BASE}/1/setup`]: [[200, { data: {} }]], [`POST ${BASE}/1/load-done`]: [[204]] });
    const h = handoffFromEnv(env(1), b.deps);
    setupOnce(h, () => ({}), true);
    teardownOnce(h, () => {}, true);
    expect(b.calls.map((c) => c.timeout)).toEqual(['5s', '5s']);
  });
});

describe('setupOnce', () => {
  it('runs setup locally without a backend, on one pod, or when no scenario has setup', () => {
    const b = stubBackend({});
    const run = () => ({ s: 1 });
    expect(setupOnce(null, run, true)).toEqual({ s: 1 });
    expect(setupOnce(handoffFromEnv(env(0, 1), b.deps), run, true)).toEqual({ s: 1 });
    expect(setupOnce(handoffFromEnv(env(1), b.deps), run, false)).toEqual({ s: 1 });
    expect(b.calls).toEqual([]);
  });

  it('pod 0 runs setup and posts its data with the upload token', () => {
    const b = stubBackend({ [`POST ${BASE}/0/setup`]: [[204]] });
    expect(setupOnce(handoffFromEnv(env(0), b.deps), () => ({ s: { marker: 'm' } }), true)).toEqual({ s: { marker: 'm' } });
    expect(b.calls).toEqual([{ key: `POST ${BASE}/0/setup`, body: { data: { s: { marker: 'm' } } }, auth: 'Bearer tok', timeout: '5s', at: 0 }]);
  });

  it('pod 0 retries the setup post once after 2 s on a network error or 5xx', () => {
    const b = stubBackend({ [`POST ${BASE}/0/setup`]: [[0], [204]] });
    expect(setupOnce(handoffFromEnv(env(0), b.deps), () => ({ s: 1 }), true)).toEqual({ s: 1 });
    expect(b.calls.map((c) => c.at)).toEqual([0, 2000]);
    const twice = stubBackend({ [`POST ${BASE}/0/setup`]: [[503], [503], [204]] });
    expect(() => setupOnce(handoffFromEnv(env(0), twice.deps), () => ({ s: 1 }), true)).toThrow('status 503');
    expect(twice.calls.map((c) => c.body)).toEqual([{ data: { s: 1 } }, { data: { s: 1 } }, expect.objectContaining({ error: expect.any(String) })]);
  });

  it('pod 0 does not retry a refused setup post', () => {
    const b = stubBackend({ [`POST ${BASE}/0/setup`]: [[413, { message: 'too big' }], [204]] });
    expect(() => setupOnce(handoffFromEnv(env(0), b.deps), () => ({ s: 1 }), true)).toThrow('too big');
    expect(b.calls).toHaveLength(2);
  });

  it('pod 0 posts the error and rethrows when setup throws', () => {
    const b = stubBackend({ [`POST ${BASE}/0/setup`]: [[204]] });
    expect(() =>
      setupOnce(handoffFromEnv(env(0), b.deps), () => {
        throw new Error('db down');
      }, true),
    ).toThrow('db down');
    expect(b.calls.map((c) => c.body)).toEqual([{ error: 'db down' }]);
  });

  it('a single pod posts the error and rethrows when setup throws, so the run shows why', () => {
    const b = stubBackend({ [`POST ${BASE}/0/setup`]: [[204]] });
    expect(() =>
      setupOnce(handoffFromEnv(env(0, 1), b.deps), () => {
        throw new Error('items path "records" is not a list');
      }, true),
    ).toThrow('items path "records" is not a list');
    expect(b.calls.map((c) => [c.key, c.body])).toEqual([[`POST ${BASE}/0/setup`, { error: 'items path "records" is not a list' }]]);
  });

  it('a single pod still throws the setup error when the backend refuses the report', () => {
    const b = stubBackend({ [`POST ${BASE}/0/setup`]: [[500]] });
    expect(() =>
      setupOnce(handoffFromEnv(env(0, 1), b.deps), () => {
        throw new Error('db down');
      }, true),
    ).toThrow('db down');
  });

  it('pod 0 reports a refused post as a setup failure and throws', () => {
    const b = stubBackend({ [`POST ${BASE}/0/setup`]: [[413, { message: 'setup data is over 1 MB' }], [204]] });
    expect(() => setupOnce(handoffFromEnv(env(0), b.deps), () => ({ s: 'x' }), true)).toThrow('setup data is over 1 MB');
    expect(b.calls[1].body.error).toContain('setup data is over 1 MB');
  });

  it('pod 1 polls every 2 s until the data is there', () => {
    const b = stubBackend({ [`GET ${BASE}/1/setup`]: [[202], [202], [200, { data: { s: 'm' } }]] });
    expect(setupOnce(handoffFromEnv(env(1), b.deps), () => ({ s: 'own' }), true)).toEqual({ s: 'm' });
    expect(b.calls.map((c) => c.at)).toEqual([0, 2000, 4000]);
  });

  it('pod 1 turns null data into an empty object', () => {
    const b = stubBackend({ [`GET ${BASE}/1/setup`]: [[200, { data: null }]] });
    expect(setupOnce(handoffFromEnv(env(1), b.deps), () => ({}), true)).toEqual({});
  });

  it('pod 1 throws at once when pod 0 failed or the run ended', () => {
    const failed = stubBackend({ [`GET ${BASE}/1/setup`]: [[409, { error: 'db down' }]] });
    expect(() => setupOnce(handoffFromEnv(env(1), failed.deps), () => ({}), true)).toThrow('db down');
    const ended = stubBackend({ [`GET ${BASE}/1/setup`]: [[409, { message: 'run r1 has already ended' }]] });
    expect(() => setupOnce(handoffFromEnv(env(1), ended.deps), () => ({}), true)).toThrow('run r1 has already ended');
  });

  it('pod 1 gives up after startGraceSec', () => {
    const b = stubBackend({ [`GET ${BASE}/1/setup`]: [[202]] });
    expect(() => setupOnce(handoffFromEnv(env(1), b.deps), () => ({}), true)).toThrow('no setup data from pod 0 after 20 s');
    expect(b.elapsedSec()).toBe(20);
  });
});

describe('teardownOnce', () => {
  it('runs teardown locally and reports nothing without a backend', () => {
    const run = vi.fn();
    teardownOnce(null, run, true);
    expect(run).toHaveBeenCalledOnce();
  });

  it('reports nothing when no scenario has teardown', () => {
    const b = stubBackend({});
    teardownOnce(handoffFromEnv(env(0), b.deps), () => {}, false);
    teardownOnce(handoffFromEnv(env(1), b.deps), () => {}, false);
    expect(b.calls).toEqual([]);
  });

  it('pod 1 posts load done and skips the scenario teardown', () => {
    const b = stubBackend({ [`POST ${BASE}/1/load-done`]: [[204]] });
    const run = vi.fn();
    teardownOnce(handoffFromEnv(env(1), b.deps), run, true);
    expect(run).not.toHaveBeenCalled();
    expect(b.calls.map((c) => c.key)).toEqual([`POST ${BASE}/1/load-done`]);
  });

  it('pod 1 retries the load done post once after 2 s on a network error or 5xx', () => {
    const b = stubBackend({ [`POST ${BASE}/1/load-done`]: [[502], [204]] });
    teardownOnce(handoffFromEnv(env(1), b.deps), () => {}, true);
    expect(b.calls.map((c) => c.at)).toEqual([0, 2000]);
    const refused = stubBackend({ [`POST ${BASE}/1/load-done`]: [[409, { message: 'ended' }], [204]] });
    teardownOnce(handoffFromEnv(env(1), refused.deps), () => {}, true);
    expect(refused.calls).toHaveLength(1);
  });

  it('a single pod runs teardown and reports ok without waiting', () => {
    const b = stubBackend({ [`POST ${BASE}/0/teardown`]: [[204]] });
    const run = vi.fn();
    teardownOnce(handoffFromEnv(env(0, 1), b.deps), run, true);
    expect(run).toHaveBeenCalledOnce();
    expect(b.calls).toMatchObject([{ key: `POST ${BASE}/0/teardown`, body: { ok: true } }]);
  });

  it('pod 0 waits for every other pod, then runs teardown and reports ok', () => {
    const b = stubBackend({
      [`GET ${BASE}/0/load-done`]: [[200, { done: [], stopping: false }], [200, { done: [1], stopping: false }]],
      [`POST ${BASE}/0/teardown`]: [[204]],
    });
    const run = vi.fn(() => expect(b.elapsedSec()).toBe(2));
    teardownOnce(handoffFromEnv(env(0), b.deps), run, true);
    expect(run).toHaveBeenCalledOnce();
    expect(b.calls.at(-1)).toMatchObject({ body: { ok: true } });
    expect(warn).not.toHaveBeenCalled();
  });

  it('pod 0 cleans up after startGraceSec and names the pods it did not hear from', () => {
    const b = stubBackend({ [`GET ${BASE}/0/load-done`]: [[200, { done: [1], stopping: false }]], [`POST ${BASE}/0/teardown`]: [[204]] });
    teardownOnce(handoffFromEnv(env(0, 4), b.deps), () => {}, true);
    expect(b.elapsedSec()).toBe(20);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('pods 2, 3 did not report load done'));
    expect(b.calls.at(-1)).toMatchObject({ body: { ok: true } });
  });

  it('pod 0 waits at most half the termination grace once a stop is seen', () => {
    const b = stubBackend({
      [`GET ${BASE}/0/load-done`]: [[200, { done: [], stopping: false }], [200, { done: [], stopping: true }]],
      [`POST ${BASE}/0/teardown`]: [[204]],
    });
    teardownOnce(handoffFromEnv(env(0), b.deps), () => {}, true);
    expect(b.elapsedSec()).toBe(2 + 15);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('pods 1 did not report load done'));
  });

  it('pod 0 reports a failed teardown with its message and rethrows', () => {
    const b = stubBackend({ [`POST ${BASE}/0/teardown`]: [[204]] });
    expect(() =>
      teardownOnce(handoffFromEnv(env(0, 1), b.deps), () => {
        throw new Error('delete refused');
      }, true),
    ).toThrow('delete refused');
    expect(b.calls).toMatchObject([{ body: { ok: false, error: 'delete refused' } }]);
  });
});
