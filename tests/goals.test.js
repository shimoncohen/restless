import { describe, it, expect } from 'vitest';
import { toThresholds, safetyThresholds, mergeThresholds, judgeGoals } from '../scenarios/_lib/goals.js';

const all = { p95Ms: 300, p99Ms: 800, errorRate: 0.01, minRate: 45, checkRate: 0.99 };

describe('toThresholds', () => {
  it('scopes every goal to the scenario tag', () => {
    expect(toThresholds(all, { scenario: 'item0' })).toEqual({
      'http_req_duration{scenario:item0}': ['p(95)<300', 'p(99)<800'],
      'http_req_failed{scenario:item0}': ['rate<=0.01'],
      'http_reqs{scenario:item0}': ['rate>=45'],
      'checks{scenario:item0}': ['rate>=0.99'],
    });
  });

  it('selects only load requests for overall goals, so setup requests do not count', () => {
    expect(toThresholds({ errorRate: 0.02 })).toEqual({ 'http_req_failed{phase:load}': ['rate<=0.02'] });
  });

  it('wraps rules with abortOnFail when asked', () => {
    expect(toThresholds({ p95Ms: 300 }, { scenario: 'item1', abortOnFail: true })).toEqual({
      'http_req_duration{scenario:item1}': [{ threshold: 'p(95)<300', abortOnFail: true, delayAbortEval: '10s' }],
    });
  });

  it('lets an errorRate of 0 pass when there are no errors', () => {
    expect(toThresholds({ errorRate: 0 })['http_req_failed{phase:load}']).toEqual(['rate<=0']);
  });

  it('returns nothing for no goals', () => {
    expect(toThresholds({}, { scenario: 'item0' })).toEqual({});
  });
});

describe('judgeGoals', () => {
  const stats = { p95Ms: 300, p99Ms: 799, errorRate: 0.01, achievedRate: 45, checksRate: 0.98 };

  it('applies the same comparisons as the thresholds, in the same order', () => {
    expect(judgeGoals(all, stats)).toEqual([
      { goal: 'p95Ms', target: 300, actual: 300, ok: false },
      { goal: 'p99Ms', target: 800, actual: 799, ok: true },
      { goal: 'errorRate', target: 0.01, actual: 0.01, ok: true },
      { goal: 'minRate', target: 45, actual: 45, ok: true },
      { goal: 'checkRate', target: 0.99, actual: 0.98, ok: false },
    ]);
  });

  it('passes a goal whose statistic is missing, like a threshold on a metric without samples', () => {
    expect(judgeGoals({ checkRate: 0.99 }, { checksRate: null })).toEqual([{ goal: 'checkRate', target: 0.99, actual: null, ok: true }]);
  });

  it('judges only the goals that are set', () => {
    expect(judgeGoals({}, stats)).toEqual([]);
  });
});

describe('safetyThresholds', () => {
  it('aborts on error rate of load requests only, so setup requests do not count, and on p99 of the named scenarios', () => {
    expect(safetyThresholds({ errorRate: 0.05, p99Ms: 3000 }, ['item1'])).toEqual({
      'http_req_failed{phase:load}': [{ threshold: 'rate<=0.05', abortOnFail: true, delayAbortEval: '10s' }],
      'http_req_duration{scenario:item1}': [{ threshold: 'p(99)<3000', abortOnFail: true, delayAbortEval: '10s' }],
    });
  });

  it('has no p99 limit for an empty list, and one on all load requests without a list', () => {
    expect(Object.keys(safetyThresholds({ errorRate: 0.05, p99Ms: 3000 }, []))).toEqual(['http_req_failed{phase:load}']);
    expect(safetyThresholds({ errorRate: 0.05, p99Ms: 3000 })['http_req_duration{phase:load}']).toEqual([
      { threshold: 'p(99)<3000', abortOnFail: true, delayAbortEval: '10s' },
    ]);
  });
});

describe('mergeThresholds', () => {
  it('concatenates rules for the same metric without mutating inputs', () => {
    const a = { http_req_failed: ['rate<=0.01'] };
    const b = { http_req_failed: ['rate<=0.05'], checks: ['rate>=0.9'] };
    expect(mergeThresholds(a, b)).toEqual({ http_req_failed: ['rate<=0.01', 'rate<=0.05'], checks: ['rate>=0.9'] });
    expect(a).toEqual({ http_req_failed: ['rate<=0.01'] });
  });
});
