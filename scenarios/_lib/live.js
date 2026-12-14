import { check as k6check } from 'k6';
import { Counter, Trend, Rate } from 'k6/metrics';
import { itemKey } from './options.js';

// k6 2.3.0's dashboard stream drops sub-metrics tagged by scenario, so each item records its own untagged
// metrics, which the dashboard streams. The dashboard's trend has no count, so requests get a Counter.
export function makeLive(run) {
  const byItem = {};
  run.items.forEach((_, i) => {
    const key = itemKey(i);
    byItem[key] = { requests: new Counter(`${key}_requests`), duration: new Trend(`${key}_duration`, true), failed: new Rate(`${key}_failed`), checks: new Rate(`${key}_checks`) };
  });
  // Run-wide twin of the item metrics; setup records nothing, so it covers only the load.
  const all = { requests: new Counter('load_requests'), duration: new Trend('load_duration', true), failed: new Rate('load_failed'), checks: new Rate('load_checks') };
  let current;
  let currentKey;
  let byClass = false;
  return {
    // A classified item's failures come from the scenario's own verdict through failure(), not from the status.
    enter(key, classified = false) {
      current = byItem[key];
      currentKey = current ? key : undefined;
      byClass = classified;
    },
    // Set only between enter(key) and enter(undefined), which main.js does around each load iteration.
    item: () => currentKey,
    failure(isError) {
      if (!current) return;
      current.failed.add(isError);
      all.failed.add(isError);
    },
    // Same rule as k6's default: 200-399 is a success, and status 0 is a request that never got an answer.
    // `expected` lists statuses a miss request is allowed to get, as http.expectedStatuses does for k6.
    response(res, expected = []) {
      if (!current) return;
      current.requests.add(1);
      all.requests.add(1);
      current.duration.add(res.timings.duration);
      all.duration.add(res.timings.duration);
      if (!byClass) {
        const isError = (res.status < 200 || res.status >= 400) && !expected.includes(res.status);
        current.failed.add(isError);
        all.failed.add(isError);
      }
    },
    // One k6 check per entry, so the metric counts each check as k6's own `checks` does.
    check(val, sets) {
      const results = Object.entries(sets).map(([name, fn]) => k6check(val, { [name]: fn }));
      for (const ok of results) {
        current?.checks.add(ok);
        if (current) all.checks.add(ok);
      }
      return results.every(Boolean);
    },
  };
}
