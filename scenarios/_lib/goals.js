// Lets the first seconds of ramp-up pass before an abort rule can fire; the backend skips them when it finds a breakpoint.
export const ABORT_DELAY_SEC = 10;
const ABORT_DELAY = `${ABORT_DELAY_SEC}s`;

// One table for the k6 thresholds and for the backend's judgement of merged results, so both apply the same rule.
// goal: [k6 metric, k6 statistic, comparison, statistic of the merged results]
const GOALS = {
  p95Ms: ['http_req_duration', 'p(95)', '<', 'p95Ms'],
  p99Ms: ['http_req_duration', 'p(99)', '<', 'p99Ms'],
  errorRate: ['http_req_failed', 'rate', '<=', 'errorRate'],
  minRate: ['http_reqs', 'rate', '>=', 'achievedRate'],
  checkRate: ['checks', 'rate', '>=', 'checksRate'],
};

// Setup runs outside every scenario, so it never carries this tag: thresholds that select it judge only the load.
export const LOAD_TAG = { phase: 'load' };
const LOAD = `{phase:${LOAD_TAG.phase}}`;

const COMPARE = { '<': (a, b) => a < b, '<=': (a, b) => a <= b, '>=': (a, b) => a >= b };

function rule(expr, abortOnFail) {
  return abortOnFail ? { threshold: expr, abortOnFail: true, delayAbortEval: ABORT_DELAY } : expr;
}

export function toThresholds(goals, { scenario, abortOnFail = false } = {}) {
  const sel = scenario ? `{scenario:${scenario}}` : LOAD;
  const out = {};
  for (const [goal, [metric, stat, op]] of Object.entries(GOALS)) {
    if (goals[goal] === undefined) continue;
    const key = metric + sel;
    if (!out[key]) out[key] = [];
    out[key].push(rule(`${stat}${op}${goals[goal]}`, abortOnFail));
  }
  return out;
}

// Like a k6 threshold on a metric without samples, a goal whose statistic is missing (null) passes.
export function judgeGoals(goals, stats) {
  return Object.entries(GOALS)
    .filter(([goal]) => goals[goal] !== undefined)
    .map(([goal, [, , op, stat]]) => {
      const actual = stats[stat] ?? null;
      return { goal, target: goals[goal], actual, ok: actual === null || COMPARE[op](actual, goals[goal]) };
    });
}

// The p99 limit applies only to the named scenarios (a load item stays unlimited so a slow target still gets measured);
// without the list it applies to all load requests.
export function safetyThresholds({ errorRate, p99Ms }, p99Scenarios) {
  const out = { [`http_req_failed${LOAD}`]: [rule(`rate<=${errorRate}`, true)] };
  if (!p99Scenarios) out[`http_req_duration${LOAD}`] = [rule(`p(99)<${p99Ms}`, true)];
  for (const scenario of p99Scenarios ?? []) out[`http_req_duration{scenario:${scenario}}`] = [rule(`p(99)<${p99Ms}`, true)];
  return out;
}

export function mergeThresholds(a, b) {
  const out = { ...a };
  for (const [key, rules] of Object.entries(b)) out[key] = [...(out[key] ?? []), ...rules];
  return out;
}
