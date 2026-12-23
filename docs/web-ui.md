# Web UI

The React app in `app/frontend`, served by the backend: what its pages show, how the live view of a running run works,
and how to build and check the app.

## Contents

- [Web UI](#web-ui)
  - [Live view](#live-view)

## Web UI

A React and MUI app in `app/frontend`: the API catalog per environment (status of each API's
scenarios, "Scan now", "Add API" and the skill command to copy), a form to start a run, a live page
(the run's state polled every 2 seconds, and live numbers, see below), a report with goals, charts, a "Download report" button and an "Export requests" button, and the
run history. "Export requests" saves every load request the pods sent as one gzip file (see "Request export" under [Backend](backend.md#backend)), with a line under it saying
how many requests were recorded and, when the log has gaps, which pods are missing or that the storage budget was full; it is not shown
for a run without a request log. "Download report" saves the report as one HTML file that opens offline and follows the
reader's light or dark setting, with every section open and without hover tooltips. Its charts keep
the shape they had when saved, so a file saved on a wide screen shows short charts on a phone. The pods' own k6 HTML reports stay
available from the API (`GET /runs/{runId}/pods/{pod}/report`) until they expire. The report's "Run pods" table shows
each pod's peak memory against its limit, its peak VUs and its memory per VU, and the report warns when a pod's peak
passed 80% of its limit, since a longer or faster run of the same scenario may then run out of memory. It follows the OS light or dark setting and works at phone width.

### Live view

While a run is going, its page shows the rate, error share, p95 and p99 as tiles and charts, for
the whole run and for each item. The backend reads each pod's k6 web dashboard stream and merges
the pods' 2-second windows: counts and rates are summed, and a percentile is the worst pod's, since
percentiles cannot be merged from summaries. It serves them as server-sent events on
`GET /runs/{runId}/live` (the page uses the browser's `EventSource`, which reconnects by itself and
is sent the windows so far again). The numbers are kept in memory only while the run is going; the
report has the exact series. If a pod's stream cannot be read, the page says "Live numbers
unavailable for pod N" with the reason and the backend retries.

The backend must run inside the cluster: it reaches the pods by their IP. A backend outside the
cluster (for example on your machine with `scripts/dev-kind.sh`) runs fine but reports every pod's
live numbers as unavailable; the report after the run is complete either way.

In a run on several pods, a breakpoint item cannot stop itself, as each pod sees only its share of
the traffic. The backend watches the merged live numbers instead, and when they break the item's
goals for 3 windows in a row it stops the run. The run then ends like a one-pod breakpoint run,
judged on the pods' exact samples, and its report says "Stopped at the breakpoint" with the reason.
Its breakpoint rate is the rate of the first of those windows, the one the reason names, even when
the Job's deadline passes while its pods are stopping.

Requirements: Node, as in the README's [Requirements](../README.md#requirements) (`node --version` must print the version in `.nvmrc`).

- Build: `npm ci && npm run build` in `app/frontend`. The backend serves `app/frontend/dist` from
  the same origin, so open `http://localhost:8080/` once the backend runs (set `RESTLESS_UI_DIR` to serve
  another directory). The backend serves no UI when the directory has no `index.html`.
- Develop: `npm run dev` in `app/frontend` serves the app with hot reload and proxies the API to
  `http://localhost:8080`.
- Check: `npm run typecheck`, `npm test` (Vitest, pure logic only) and `npm run build`. The `frontend`
  job in CI runs the same.

Limits of this version: time series charts appear once a run has been collected, and each
target URL the run form does not offer (see [Target URLs](scenarios.md#target-urls)) is typed in it. The last value used
in each environment is remembered in this browser only, never shown in another environment and never shared with
other people; a remembered value counts as a value. An empty target offered exactly one URL is filled in; with
several, pick one.
