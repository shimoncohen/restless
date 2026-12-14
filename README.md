# RESTless

AI-native API testing: load, stress, spike, soak and breakpoint testing for HTTP APIs, built on k6.

## Contents

- [Requirements](#requirements)
- [Run a scenario locally](#run-a-scenario-locally)
- [Add a scenario](#add-a-scenario)
- [Agent skills](#agent-skills)
- [Run configs](#run-configs)
- [Profiles and goals](#profiles-and-goals)
- [Checks](#checks)
- [Backend](#backend)
- [Backend configuration](#backend-configuration)
- [Backend on a local kind cluster](#backend-on-a-local-kind-cluster)
- [Deploy with Helm](#deploy-with-helm)
- [Web UI](#web-ui)

## Requirements

- Node: `node --version` must print the version in `.nvmrc` (https://nodejs.org; `nvm install` reads it). CI uses the same file, so a matching npm keeps lockfiles in sync.
- Docker with Compose: `docker compose version` must succeed (https://docs.docker.com/get-docker/).

## Run a scenario locally

```bash
npm ci
sh scripts/run-local.sh examples/httpbin-pass.json
```

This starts an echo service (go-httpbin), waits until it answers, and runs the scenario in the
runner image. Stop the echo service afterwards with `docker compose down`. Results land in
`results/`:

- `summary.json`: the k6 summary, including each goal's pass or fail.
- `report.html`: the k6 report, to open in a browser. k6 skips it for runs shorter than about 20 s.
- `samples.csv.gz`: every request sample, used later to merge results across pods.
- `exit_code`: `0` all goals met, `99` a goal failed, `105` stopped, `107` script error. Any other
  code is an error. If the results directory cannot be created, the container exits 1 without an
  `exit_code` file.

The last lines of the run's output list every failed goal (`goal failed: <metric> <rule>`). While a
run is going, the live k6 dashboard is at http://localhost:5665.

## Add a scenario

1. Create `scenarios/<name>/manifest.yaml` (schema: `scenarios/_schema/manifest.schema.json`;
   example: `scenarios/httpbin/manifest.yaml`).
2. Create `scenarios/<name>/requests.js` exporting `iterate(ctx, data)`, and optionally
   `setup(ctx)` and `teardown(ctx, data)`. Send requests with `ctx.get`, `ctx.head` and
   `ctx.send(method, path, body, params)`; they add the target URL, the auth token and the run ID.
   Check responses with `ctx.check(value, { name: fn })`: it is k6's `check` and also feeds the run
   page's live check rate per item. Importing `check` from `'k6'` in a scenario is not allowed, and
   `npm run scenarios:verify` fails it.
3. Writes (`ctx.send`) are refused when the manifest's `writeEnabled` is empty. Once it lists any
   write, every `ctx.send` in that scenario is allowed, so keep write scenarios to the endpoints
   they list. A scenario that enables writes must export `teardown`.
   In a run on several pods, `setup` and `teardown` still run once (see "Setup and teardown on
   several pods" under [Backend](#backend)). What `setup` returns
   is stored in the backend while the run is active, so it must not hold secrets and must stay
   under 1 MB as JSON.
4. Run `npm run scenarios:registry`, then `npm run scenarios:verify`.

Generated code in `requests.js` sits between `// restless:begin <key>` and `// restless:end <key>` marker
comments, one section per endpoint (`GET /pets/{petId}`) or a name (`mix`). `update-stale-scenarios`
rewrites only those sections, so edits outside them are kept. The verify command checks that the
markers pair up and that each endpoint section is in the manifest's `endpoints`.

### Random values, samplers and the request mix

A scenario declares limits for its random values under `params` in `manifest.yaml`: `enum` (`values`),
`number` and `int` (`min`, `max`), `list` (`min`, `max` length) and `geo` (an area as `minLat`,
`maxLat`, `minLon`, `maxLon`, and `nearDeg`); values from another service are `source` (see "Values from another service"). `scenarios/_lib/values.js` turns them into generators
that draw from a seeded random source, so the same run id gives the same sequence per worker.

A scenario whose valid values depend on the target's data exports `sampler` from `requests.js`
(as `export const sampler`, the only form detected) instead of `iterate`: `explore`, `near`, `miss`, `classify` and `send`, with an optional
`missStatuses` and an optional `keep(input, res)` that returns the part of a valid input worth building on (deliveries-api-writes keeps only the stops that got a price). `scenarios/deliveries-api-writes` is the example. Before the load starts, the run
probes the target with `explore` (at least 100 requests, up to 300 until 30 valid inputs are
found, at most 10 requests a second, each probe timing out after 10 seconds) and shares the valid inputs with every pod.
Discovery lasts at most about 70 seconds, below the start grace the other pods wait for pod 0.

Each item of a run may carry a request mix, the API field `mix` (not the endpoint `mix` section of requests.js): whole percentages of `valid` (built from a found valid input),
`explore` and `miss` requests. Empty fields share what the others leave, in the ratio 70:20:10;
all three given must add up to 100. When discovery found nothing valid, the valid share goes to
`explore`. `summary.json` records the discovery numbers and the mix achieved, and the run page shows
them per item.

### Values from another service

When a scenario's valid values live in another service (the delivery zones a zones API lists, whose
areas decide where a stop can get a quote), the manifest declares a `source` under `sources`: the
cataloged API it reads (`api`), a request to it (`method`, `path`, `query`, `body`) and JSON paths
that turn the answer into items: `items` (a list; one object counts as a one-item list), `id`,
`label` and `fields`. A path is dotted names and `[index]`, such as `data.zones[0].id`; names with
other characters are not supported. The answer must be JSON.

A param of type `source` draws one item, evenly at random. Other params read the item drawn for the
same request: `within: zone.area` on a `geo` param draws a point inside a GeoJSON Polygon or
MultiPolygon, and `from: zone.service` on an `enum` param takes the item's field. A miss uses
a point outside the footprints of all items, not only the picked ones. `scenarios/deliveries-api-writes`
is the example.

On the new-run form, each source param is a search over the items the source lists (at most the
first 1000), left on "Random (any item)" by default or limited to picked items, and each source API
gets a target URL like a scenario does. In a run config the source's base URL goes in `targets` under
the API's name, and an item carries `values: { <param>: [ids] }`.

Failures end the run with the reason, before any load:
- The form shows the error text when the source cannot be listed (not an allowed host, no answer in
  10 seconds, not JSON, no items at the path). Starting a run is refused when a picked item is no
  longer listed, a `values` key is not a source param, or the source's target is missing or not on an
  allowed host.
- Starting or restarting a run is refused when a source cannot be read, lists no item, or a picked
  item lacks a field a param uses or has an invalid footprint. Other such items are dropped and
  counted in `summary.json` and on the run page.
- The backend reads each source once and gives every pod the items in a gzipped file (a ConfigMap
  mounted at `/restless/run`), so a pod holds them once instead of once per virtual user. Only the fields
  a param uses are kept. Starting is refused when that file is over 1,000,000 bytes: narrow the source
  query (for example its page size).
- On a restart the sources are read again. A picked item that is no longer listed is replaced by
  another listed item that is not picked, and the restart is refused only when none is left.
- Without the file (`run-local.sh`, docker compose, an older backend) setup loads the sources
  itself and shares them with the other pods in the setup data, which fails when it passes the
  backend's 1 MiB setup limit.
- No credential is sent to a source unless it declares `auth: { in: header | query, name: <name> }`;
  then the run environment's `authSecret` token goes in that header or query parameter. The
  backend reads the token from the Secret the chart mounts at `/etc/restless/auth/<environment>/token`
  (override the directory with `RESTLESS_AUTH_DIR`), and a source that declares `auth` fails with the
  environment's name when no token is mounted. Locally, setup reads `RESTLESS_AUTH_TOKEN`. The run's id
  goes in the `X-Restless-Run-Id` header.

The backend reads `scenarios/_lib/items.js` and `options.js` from the runner image, so the backend and the runner image must come from the same release.
Update the app (backend) image before or together with the runner image: an older backend with a newer runner image judges a p99 trip on a non-load item as `failed` instead of `aborted`.

A scenario belongs to the catalog API whose name equals its manifest's `service`. A scenario
generated from a spec records in its manifest the `specHash` that
`GET /environments/{environment}/apis/{api}/spec` returned with the spec; once any instance of the
API runs another spec, the catalog shows the scenario as outdated.

## Agent skills

Five Claude Code skills in `.claude/skills/` write and check scenarios. Run them in Claude Code from
the repo root; the Catalog page shows the command to copy for an API that needs one.

| Command | Does |
|---|---|
| `/generate-scenarios <api>` or `all missing` | Reads the API from the catalog, writes `scenarios/<api>/` (reads) and, after you agree, `scenarios/<api>-writes/` (writes with teardown), plus `tests/<scenario>-sampler.test.js` and its recorded request and answer in `tests/fixtures/` when values come from another service, runs the verify command, those tests and a smoke run, and prepares a PR |
| `/update-stale-scenarios <api>` or `all outdated` | Diffs each outdated scenario's `spec.snapshot.json` against the current spec, rewrites only the generated sections, and puts a per-endpoint change list in the PR |
| `/add-load-profile <description>` | Writes a profile in `scenarios/_profiles/`, registers it, adds its test in `tests/profiles/` and its row above |
| `/add-suite <traffic mix>` | Writes `scenarios/_suites/<name>.yaml`, runs the verify command and a suite smoke run |
| `/verify-integration` | Runs the verify command and a smoke run of each scenario and suite the branch changed, and reports failures with fixes; changes nothing |

The rules they share are in `.claude/skills/scenario-rules.md`. They ask before they push or open a
PR, and when the spec leaves something open, such as test data or which endpoints may write.

They reach the backend at `RESTLESS_BACKEND_URL` (default `http://localhost:8080`) in the environment
`RESTLESS_ENV` (default `dev`). Smoke runs go only to `dev` or `local`, never to an environment marked
production, at 1 request per second for 30 seconds through `POST /runs`. The backend reads scenarios
at startup and the pods run the runner image, so to smoke-run a scenario that is not merged, run
`sh scripts/dev-kind.sh`, restart the backend, and use `RESTLESS_ENV=local`. With
`kubernetes.scenarioImages` set, the scenarios come from those images instead (see
[Scenario images](#scenario-images)).

The deterministic steps are scripts, each with tests in `tests/`:

- `node scripts/skills/catalog.mjs list|api|spec|repos`: the catalog's APIs, one API, one instance's
  spec written to a file (it checks the spec's hash), or the deployed scenario repos. `repos --api <api>`
  adds `holdsApi: true` to each repo that holds one of that API's scenarios. It names an unreachable
  backend and a response that is not JSON.
- `node scripts/skills/spec-diff.mjs <old> <new> [--manifest <file>] [--markdown]`: added, removed and
  changed endpoints between two specs, following `$ref`s.
- `node scripts/skills/smoke-run.mjs --scenario <name>... | --suite <name> [--target <scenario or API>=<url>]`:
  starts a smoke run, waits for it, and exits 0 only when it passed. The target is the catalog's
  first current instance of the manifest's `service` unless `--target` names one.
- `node scripts/skills/changed.mjs [--base <ref>]`: the scenarios, suites and profiles a branch
  changed. It refuses a base that starts with `-`.
- `node scripts/skills/har.mjs <file.har> [<base URL>]`: the endpoints of a HAR recording. It prints
  methods, paths with id-like segments masked as `{id}`, status, body shape (value types only) and
  query parameters. A query value is shown only when it is a plain word under a name that does not
  look like auth; every other value, and all body values, never appear and the skill asks you for
  them. It never prints headers or cookies.

## Run configs

A run config is JSON passed to k6 as `RESTLESS_RUN`; see `examples/`. `targets` maps each scenario to an
http(s) base URL, `safety` sets the abort limits (`errorRate` from 0 to 1, `p99Ms`), judged on the load's requests
only (not setup's).

The `p99Ms` limit is judged per item and skips `load` items: those run for their planned duration at the
rate the target sustains, and their latency is judged only by their goals. Every other profile keeps both limits.

Each item picks a scenario, a profile, a peak rate (requests per second) and a duration in seconds.

If a manifest declares `auth`, the token comes from the environment variable named by
`auth.tokenEnv` (default `RESTLESS_AUTH_TOKEN`), and the run refuses to start without it. Locally,
`RESTLESS_AUTH_TOKEN` is passed through to the k6 container; for another variable, run
`docker compose run --rm -e NAME k6` directly instead of `scripts/run-local.sh`. Never put tokens
in run configs or scenario files. Tokens sent as a query parameter are kept out of the results,
because the `url` tag is not recorded.

In the run, items are named `item0`, `item1`, … by their position in `items`; those names appear as
the `scenario` tag in `samples.csv.gz` and in `summary.json` thresholds.

## Profiles and goals

| Profile | Shape | Limits |
|---|---|---|
| smoke | Constant, at most 2 req/s | |
| load | Ramp to the rate over 10%, hold 80%, ramp down 10% | duration ≥ 10 s |
| stress | Ramp to the rate, then step to 1.5x and 2x | duration ≥ 10 s |
| spike | 10% of the rate, jump to the full rate, drop back, recover | duration ≥ 10 s, rate ≥ 10 |
| soak | Constant rate for the whole duration | |
| breakpoint | Linear ramp from 0 to the rate; stops at the first goal it breaks | duration ≥ 10 s |

Goals: `p95Ms`, `p99Ms`, `errorRate` (0 to 1), `minRate` and `checkRate` (0 to 1). `minRate`
(req/s) is the item's request count divided by the whole run's duration, so in a mixed run with
items of different lengths, and in ramped profiles, set it below the peak. Manifest goals are
defaults; run items override them. Breakpoint ignores `minRate`. The backend fails an item that sent
no requests, and fails a `minRate` goal on an item with one request, as no rate can be measured.

## Checks

- `npm test`: unit tests.
- `npm run scenarios:verify`: manifests, registry freshness, generated sections, that each
  `openapi` scenario's `specHash` is the hash of its `spec.snapshot.json`, that the backend's own
  scenario source lists every scenario, profiles, suites, and a `k6 inspect --execution-requirements`
  of every scenario and of every profile. It loads the backend's build
  (`app/backend/dist/scenarios/scenarioSource.js`), so run `npm ci && npm run build` in
  `app/backend` first, and again after backend changes; it warns when the build is older than
  `app/backend/src/scenarios`. It uses Docker (`DOCKER_BIN` names another docker binary) unless
  `K6_BIN` points to a local k6, and reports a missing docker or k6 once. CI runs it on every PR, in
  the `backend` job after the build.
- `npm run test:e2e`: runs the passing and failing examples through Compose and checks the exit
  codes, the result files and the goal verdicts.
- `npx vitest run tests/helm` (part of `npm test`): renders the chart with each file in `helm/ci` and
  checks its invariants (one replica, init container order, the RBAC rules, Route or Ingress, labels)
  and that the rendered config passes the backend's own validation. It needs helm and the backend
  build, and is skipped with a warning when helm is missing, except in CI. CI runs it in the `chart`
  job, which also runs `helm lint --strict` with each file in `helm/ci` and builds the app image.
- `sh scripts/e2e-kind.sh`: installs the chart into a kind cluster and checks the running backend
  through its API; see [Backend on a local kind cluster](#backend-on-a-local-kind-cluster).

## Backend

The backend in `app/backend` serves the run API. It:

- loads the platform config file and the scenarios directory at startup, and checks that the
  database and Kubernetes answer; it refuses to start, naming the reason, when any of them is
  missing, invalid or unreachable,
- lists the environments, scenarios and profiles,
- discovers APIs: it scans each environment's `scanNamespaces` for Services that serve an OpenAPI
  spec at `/docs/api.json`, and takes APIs added by hand (see **Discovery** below),
- starts a run as a Kubernetes Indexed Job, only after every guard passes: known environment, target
  URL rules, allowed hosts, rate limit, production confirmation, pod limit, the concurrent-run limit and one run per target host,
- follows each run to its end and releases its target locks when it ends,
- stops a run, and restarts it with new rates,
- lists runs and returns one run.

**Pod sizing.** A run gets the most of these that it needs: one pod per `capacityPerPod` req/s of its
peak rate, and enough pods that their pre-allocated VUs fit in the VUs one pod can hold. A pod holds
`(90% of kubernetes.resources.limits.memory - podBaseMemoryMi) / memoryPerVuMi` VUs, at most
`vusPerPod`, and at least 1. A scenario's manifest can set its own `memoryPerVuMi`; one without uses
`kubernetes.memoryPerVuMi`, and a run with several scenarios sizes its pods for the costliest one. A run that needs more pods than `limits.maxPodsPerRun` is refused.

k6 can grow a scenario from its pre-allocated VUs to four times as many when the target slows down.
The run config therefore carries `pods` and `maxVusPerPod`, and the scenarios' `maxVUs` are lowered so
that their total stays within `pods * maxVusPerPod`, shared between the items in proportion to their
pre-allocated VUs and never below an item's own. Past the cap k6 drops iterations (`dropped_iterations`)
instead of starting VUs the pod's memory cannot hold.

**Discovery.** A scan lists the Services of each namespace in the environment's `scanNamespaces` and
requests `/docs/api.json` on each TCP port of each Service (ports named `http` or `https` first), at
`http://<service>.<namespace>.svc.cluster.local:<port>`. The first answer that is an OpenAPI 3 or Swagger 2
document, in JSON or YAML, becomes an instance (`<namespace>/<service>`) of an API. The API name
starts from the Service's `app.kubernetes.io/name` label, or the Service name when the label is
missing or not a valid name, and adds the spec's `info.title` in lowercase with dashes: label
`nginx` and title `Status API` give `nginx-status-api`. A title that already equals the label or
starts with `<label>-` is used as is, so label `petstore` and title `Petstore` give `petstore`. The
name is cut at 63 characters. It is set when an instance is first seen and kept while its label stays
the same, so a later title edit does not rename the API; a label change moves the instance to the
API its new name gives, and an API left with no instance is removed. So several Helm releases of one service, in one namespace or several,
are one API with an instance each, while unrelated Services that share a label are separate APIs.
A Service with no usable spec makes no API: the scan only counts it (`servicesWithoutSpec`), unless
it had a spec before, which it keeps.

Each instance keeps its own spec and `specHash` (a sha256 of the spec with its keys sorted). An
instance is current when the last successful scan of its namespace found its Service (even when the
Service gave no spec that time) and the namespace is still in `scanNamespaces`; an instance added by
hand always is. A scan that cannot list a namespace changes nothing for it. A Service that is gone
keeps its instance for history, not current, with the time it was last seen.

The API's newest spec version is the one first seen most recently on a current instance (on any
instance when none is current); a new release of an old version keeps that version's first-seen
time, so it never counts as newest. The API's endpoints come from its newest version, rebuilt when
that changes, each with `isWrite` for `POST`, `PUT`, `PATCH` and `DELETE`. A scan also refetches the
APIs added by spec URL.

The backend scans every environment at startup and every `discovery.scanIntervalSec` (0 turns that
off), and on `POST /environments/{environment}/scan`. Each spec request gives up after
`discovery.fetchTimeoutSec` and above `discovery.maxSpecMb`, and does not follow redirects. A scan
asked for while one runs for the same environment waits for that one.

An API can also be added by hand: by spec URL (its host must be in the environment's
`allowedHosts`), by uploading a spec file, or by base URL alone, for services without a spec such as
GeoServer or MapProxy. Such an API has one instance, named `manual`. Its name wins over
scanned Services with the same API name, which the scan reports as `skipped`. "Delete API" on its
Catalog entry removes it with its instance and endpoint list; its scenario files and past runs stay.

Each API's status comes from the scenarios whose `service` is its name: `outdated` when one of them
was generated from a spec version that a current instance does not run (its `specHash` differs from
that instance's), else `missing` when it has no scenario or an endpoint none of them lists, else
`ok`. Instances that are gone do not count, so an API with none current is judged as if it had no
spec versions.

**Results upload.** After k6 exits, each pod uploads its files to the backend at `results.backendUrl`:
the k6 summary, the HTML report (k6 writes none for runs shorter than about 20 seconds), and the
samples of the metrics the merge needs (`http_req_duration`, `checks`, `dropped_iterations`), each
gzip-compressed. Last, it reports k6's exit code and the container's peak memory and memory limit in bytes
(read from its cgroup; the limit is left out when the container has none), so a pod counts as done only
once all of its files have arrived. Each request is tried up to 4 times, 5, 10 and 15 seconds apart; a refusal (`4xx`) is
not retried. A request times out after 30 seconds plus 2 seconds per MB of its body, so a 2 MB samples
file gets 34 seconds. The whole upload has a deadline of 10 minutes (`RESTLESS_UPLOAD_DEADLINE_SEC`):
after it the remaining files are skipped and the exit code is still sent once. The uploads happen
before the pod exits, also after a stop, within the `terminationGraceSec` the pod has. A pod that cannot upload logs that and still exits with k6's exit
code; the backend then uses the exit code Kubernetes shows, and the pod counts as missing its results.

Only the run's own pods can upload. Each run gets a random token: the backend stores only its sha256
and passes the token to the pods in a Secret named like the Job. The Secret is owned by the Job, so it
is deleted with it, and the Job is created suspended and resumed once the Secret exists. Uploads are
refused with `401` without the token, `409` once the run has ended and `413` above
`results.maxUploadMb`. The backend stores the files in `run_artifacts` and the exit codes in
`run_pods` (with the memory numbers); `run_artifacts.size` is the compressed (gzip) size.

**Setup and teardown on several pods.** A run on several pods runs a scenario's `setup` and
`teardown` once, on pod 0, and hands the data over through the backend with the same upload token:

- Pod 0 runs `setup` and posts what it returned to `POST /runs/{runId}/pods/0/setup` (`413` above
  1 MB). The other pods poll `GET /runs/{runId}/pods/{pod}/setup` every 2 seconds for at most
  `startGraceSec`, then start their load with that data. When `setup` throws on pod 0, pod 0 posts
  the error, every pod fails, and the backend ends the run as `error` (`setup failed in pod 0: ...`).
  The only pod of a one-pod run keeps its data but posts a setup error the same way.
  The data is deleted when the run ends; it must not hold secrets.
- When its load ends, each other pod reports it (`POST /runs/{runId}/pods/{pod}/load-done`) and
  skips `teardown`. Pod 0 waits for all of them, at most `startGraceSec` after its own load ended,
  or at most half of `terminationGraceSec` once the run was stopped. Then it runs `teardown` anyway
  and logs which pods did not report.
- Pod 0, or the only pod of a one-pod run, reports the teardown outcome. The results show it as
  `cleanup`: `ok`, `failed` with the error message, `unconfirmed` for a write scenario whose teardown
  never reported, or `none` when no scenario has a teardown. The run page shows "Cleanup failed:
  <message>" or "Cleanup not confirmed". The History page's "Cleanup" filter lists the runs in
  either state with their targets and run IDs, so their leftover test data, which carries the run
  ID, can be found and removed by hand.

Without `RESTLESS_BACKEND_URL` (`scripts/run-local.sh`) `setup` and `teardown` run in the one container as
before and nothing is reported.

**Judging.** Once every pod has ended, the run becomes `collecting` and keeps its target locks. When
every pod has reported its exit code, or `results.uploadGraceSec` after the last pod ended, the
backend merges the pods' samples and judges the goals:

- per item (the `scenario` tag `item<i>`) and for the whole run: requests, errors, error rate, exact
  p50, p90, p95, p99 and max latency across all pods (k6's percentile method), checks rate and
  dropped iterations,
- the achieved rate of an item over its own active window, from its first to its last request, so a
  short item in a long mixed run is not measured over the whole run,
- a 5-second time series per item and for the whole run: rate, errors and p95,
- the peak rate of each row (`peakRate`): the highest rate among its 5-second buckets, which the run
  page shows under the achieved rate,
- for a breakpoint item, the rate of the first 5-second bucket after the first 10 seconds whose own
  numbers break a goal, or, when the backend stopped the run at its breakpoint, the rate its reason
  names.

The goals are the ones k6 would apply (`judgeGoals` in `scenarios/_lib`, loaded from the scenarios
directory): the manifest's, overridden by the item's, with `minRate` dropped for a breakpoint item;
the run's overall goals apply to the whole run. A goal without samples passes, like a k6 threshold on
a metric without samples. An item with no requests at all fails the run (`item <N> produced no
requests`). The results go to `run_results` and `run_timeseries`; the samples are deleted in the same
transaction that ends the run and releases its locks. The merge holds every request's latency in
memory: about 8 bytes per request, plus 8 more while one item's latencies are sorted, and about
2.3 s per million requests. For 10 pods at 200 req/s for an hour (7.2 million requests) that is at
most about 115 MB and 17 s.

The merge runs on the backend's event loop, so a large run can block the API for seconds while it is
judged, not only delay the next watcher tick. Move it to a worker thread if runs of that size become
usual. Run only one backend replica: the collector is not guarded across replicas.

The API serves the merged results, the time series and each pod's HTML report (see the requests below).

**Restart and stop results.** A restart ends the old run at once, so its pods' uploads are refused with
`409` and that run has no results; the new run has its own. A plain stop keeps its results: the run
waits in `collecting` for its pods' uploads, then is judged from them.

**Upload memory.** The backend holds each uploaded file in memory while it reads it, and handles at most
4 uploads at a time; the others wait. Give the backend memory for `results.maxUploadMb` times 4 plus
its usual use. Samples take about 13 bytes per request after gzip: 256 MB holds about 20 million
requests, for example 200 requests per second for 28 hours.

**Request export.** Each pod records the load requests its scenarios send (not setup, teardown or discovery
requests) and uploads them in parts to `POST /runs/{runId}/pods/{pod}/artifacts/requests/{part}` (part 0, 1, 2, ...,
gzip-compressed NDJSON, `X-Restless-Lines` with the part's line count). A part holds up to `results.maxUploadMb` of raw text
before it is compressed. `GET /runs/{runId}/requests` sends all parts, by pod and then part, as one gzip file that
decompresses to one JSON object per line:

- `t` (ISO time), `item` (index of the run item), `kind` (the request kind the scenario gave, or `null`), `method`,
  `path` (as the scenario passed it, so without the auth query), `body` (the request body when it was text, else `null`),
  `status`, `ms` (duration) and `error` (only when k6 reported one).

Each pod stops recording once it has recorded `results.requestsBudgetMb` of raw lines (`RESTLESS_REQUESTS_MAX_BYTES` in
the Job; gzip makes the stored size smaller, so one pod never stores more than the budget). It counts the lines it skipped,
sends the count in `X-Restless-Truncated` with its last part, and the run's results mark the export incomplete. On dev a write
request line was about 6.6 KB raw and 1.9 KB stored, so 3,072 MB holds about 1.6 million such requests; requests without a
body are smaller.

No request headers and no auth tokens are recorded, and only load requests are. Parts are stored in Postgres
(`run_artifacts`, kind `requests`) with their own retention and a total budget:

- `results.requestsRetentionDays` (default 7): a run's whole log is deleted by the sweep once its newest part is older than this, and the run's
  download then answers `404`.
- `results.requestsBudgetMb` (default 3072): the total stored size of the parts of all runs. A part that would pass it
  is refused with `413`, before its body is read when its declared size already does not fit. The pod then skips its remaining
  parts, the run is counted as having refused parts, and its results say the export is incomplete. Nothing already stored is
  removed to make room. Give Postgres at least 5 GiB of free storage with the default budget.

`GET /runs/{runId}/results` has a `requests` object: `lines`, stored `bytes`, `pods` with a first part, `missingPods` (pods
that reported an exit code or uploaded a summary but have no first part), `refused`, `skippedLines` and `truncatedPods` (pods that hit the cap) and `complete`. It is `null` when
no part is stored: every run from before the export, a run whose log was deleted, and a run whose parts were all refused.

**Run states.** A run is admitted as `starting`. Every `pollIntervalSec` the backend reads each active
run's Job and pods:

| Seen | Run becomes |
|---|---|
| Any pod running | `running` |
| Every pod has ended, or a stopped run's Job is gone | `collecting` |
| A pod waiting with `ErrImagePull` or `ImagePullBackOff` for longer than `startGraceSec` | `error`, and the Job is deleted |
| A pod waiting with `InvalidImageName`, `CreateContainerConfigError` or `CreateContainerError` | `error` at once, and the Job is deleted |

A collecting run is judged, then ends by the worst of its pods' exit codes (each pod's uploaded code,
else the one Kubernetes shows):

| Exit codes and uploads | Run becomes |
|---|---|
| Every pod exited 0, or a one-pod run exited 99 on a goal | `passed` or `failed` by the merged goals; a failed run's reason names each failed goal |
| A one-pod run exited 99 and its summary shows a safety limit failed, or a pod of a multi-pod run exited 99 (multi-pod pods carry only the safety limits) | `aborted`, naming the pod |
| A pod exited 105 (SIGTERM) | `aborted`; `stopped by user` after a stop, also for a pod killed before it uploaded |
| A pod whose container Kubernetes shows as `OOMKilled` | `error`, with the reason `pod N ran out of memory (limit 512Mi)`, the limit being the one in the pod's spec |
| Any other exit code, a pod without one, a pod that did not upload, or the Job's deadline passed | `error` |

A one-pod run that exited 99 without a readable summary is judged by the merged goals alone, so it
ends `passed` or `failed`, never `aborted`.

A run whose results cannot be judged because the merge keeps failing ends `error`
(`could not judge results: ...`) once it has been collecting for `2 * results.uploadGraceSec`, at
least 300 seconds, so its target locks are released. A stopped run waits at most 5 seconds for
missing uploads, and the samples a pod uploaded are merged even when it never reported an exit code
(the pod then counts as missing).

`verdict` holds the goals' verdict also for an `aborted` or `error` run that has results, and
`incomplete` is true when a pod's results were missing or unreadable. `exitCodes` holds each pod's
exit code, by pod index. `oomKilledPods` lists the pods killed for memory, and `podResults` gives each pod
that reported its `exitCode`, `memoryPeakBytes`, `memoryLimitBytes` (null when unreadable or without a
limit) and `vusMax`, the most VUs its k6 had at once (null when its summary was unreadable), so a run that nears its limit can be spotted before a pod is killed. When a run ends, its target locks are released in the same transaction.
Finished Jobs are kept for an hour (`ttlSecondsAfterFinished`), with their pod logs. `finished` only
appears on runs that ended before goals were judged.

**Sweep.** At startup and every `sweepIntervalSec` (300 in the example), the backend also:

- marks a `starting` run with no Job as `error` (`no Job was created`) once it is older than
  `startGraceSec` (120 in the example),
- marks a `running` run whose Job is gone as `error` (`the Job is gone`),
- deletes unfinished Jobs whose run has ended or is unknown, such as a Job left by a failed start,
- deletes HTML reports older than `results.reportRetentionDays` (365 in the example), request logs older than
  `results.requestsRetentionDays` (7), and the samples of runs that ended without being judged. Summaries are kept (up to 16 MB per pod); only
  samples, reports and request logs are pruned.

The startup pass also picks up runs whose Job ended while the backend was down. A Job removed by its
TTL before the backend saw it leaves the run as `error` (`the Job is gone`).

| Request | Does |
|---|---|
| `GET /environments` | The environments from the platform file, with the auth Secret's name and key but never a token |
| `GET /scenarios` | Each valid scenario's `repo` (its scenario repo, `null` for scenarios inside the runner image), service, endpoints, write-enabled endpoints, default goals, whether it takes a request mix and the sources it reads values from |
| `GET /environments/{environment}/scenarios/{scenario}/sources/{source}?target=<base URL>` | The `id` and `label` of the items a scenario's source gives, at most 1000, read with the manifest's request and a 10 second timeout. `400` for a target that is not an allowed host or not a URL; `404` for an unknown scenario or source; `502` with the reason when the source cannot be read |
| `GET /repos` | The loaded scenario repos: `name`, `gitUrl`, `runner` (the runner version it was built for) and its `scenarios`. Empty when every scenario is inside the runner image |
| `GET /profiles` | The load profile names |
| `GET /environments/{environment}/apis` | The environment's APIs by name, with their instances (each with `current` and last seen), counts of current instances, their spec versions and gone instances, endpoint, scenario and missing-endpoint counts, `status` (`ok`, `outdated`, `missing`) and the newest run of their scenarios (`lastRun`) |
| `POST /environments/{environment}/apis` | Adds an API by hand. Body `{ "name", "baseUrl" }` plus at most one of `specUrl` and `specText` (the spec file's contents). `201` with the API; `400` for a spec URL outside `allowedHosts`, a spec that cannot be fetched or is not OpenAPI; `409` when the name is taken; `413` when the spec is over `discovery.maxSpecMb` |
| `GET /environments/{environment}/apis/{api}` | One API with its instances (namespace, Service, base URL, `specHash`, last seen, `current`, and `differs` when it runs another version than the newest), each endpoint's `isWrite`, status and covering scenarios, and each scenario's `specHash` and status |
| `DELETE /environments/{environment}/apis/{api}` | Deletes an API added by hand, with its instance and endpoints. `204`; `404` for an unknown API; `409` for a scanned API, which the next scan would add back. |
| `GET /environments/{environment}/apis/{api}/spec` | `{ instance, specHash, spec }` for the instance named by `?instance=` (for example `team-a/orders-api`), or for the newest version without it. This is what the skills generate from and record. `404` for an unknown instance or one without a spec |
| `POST /environments/{environment}/scan` | Scans now and answers when done: per instance `new`, `changed`, `unchanged`, `noSpec` (an instance seen before, or a spec URL added by hand, gave no spec this time; with the reason), `skipped` (an API added by hand has the name, or its stored spec URL's host is no longer in `allowedHosts`) or `error` (the instance could not be stored), plus `errors` for the namespaces that could not be listed and the APIs whose endpoints could not be rebuilt, and `servicesWithoutSpec`, the count of Services never stored that gave no spec |
| `POST /runs` | Starts a run. `201` with the run in state `starting`; `400` when a guard or the API spec refuses it; `409` when a target host is in use or the concurrent-run limit is reached; `502` when Kubernetes refuses the Job, in which case the run is recorded as `error` and its locks are released. A refused run leaves no Job and no rows. |
| `GET /runs` | Runs, newest first, filtered by `environment`, `state` and `cleanup=problem` (cleanup `failed` or `unconfirmed`), paginated with `limit` (default 20, at most 100) and `offset`. Each run carries its `cleanup` |
| `GET /runs/{runId}` | One run with its items, `verdict` (`passed`, `failed`, or `null` until judged, when the run was given up, or when nothing was uploaded), `incomplete`, `collectingAt`, `oomKilledPods` and `podResults` |
| `GET /runs/{runId}/results` | The merged results with each goal's target, actual value and verdict: one per item, then the whole run (`item` null). Empty until the run is judged. Also `cleanup`, the teardown outcome (see "Setup and teardown on several pods" above), `serviceMetrics`, one entry per target (see "Service metrics" below), and `requests`, what the request export holds (see "Request export" above). Read-only. |
| `POST /runs/{runId}/service-metrics/retry` | Copies the service metrics again for the targets whose status is `unavailable`, and answers with every target's metrics (the `serviceMetrics` of the results). `409` when the run has not ended or no target is unavailable. |
| `GET /runs/{runId}/timeseries` | The 5-second series (rate, errors, p95) per item, then the whole run. Paged by points with `limit` (default and maximum 20,000) and `offset`; `total` is the point count of the run, so read until `offset` reaches it. A 24-hour run has 17,280 points per item. |
| `GET /runs/{runId}/pods/{pod}/report` | The pod's k6 HTML report, gzip-encoded, as an attachment (`Content-Disposition`) so its inline scripts never run on the API's origin. `404` says whether the run has not ended, the report expired (older than `results.reportRetentionDays`), or none was uploaded (k6 writes none for runs shorter than about 20 seconds). |
| `GET /runs/{runId}/requests` | Every load request the run's pods sent, as one gzip file of NDJSON (`application/gzip`, no `Content-Encoding`, an attachment named `restless-run-<runId>-requests.ndjson.gz`). `404` for a run with no request log: from before the export, deleted after `results.requestsRetentionDays`, or its pods stored none. |
| `POST /runs/{runId}/pods/{pod}/artifacts/requests/{part}` | A pod uploads one part of its request log (pods only, with the run's upload token). `204`, `400` not gzip or no `X-Restless-Lines`, `401`, `409` run ended, `413` the part or the storage budget (`results.requestsBudgetMb`) is exceeded. |
| `POST /runs/{runId}/stop` | Deletes the Job. `202` with `stopRequestedAt` set; the run keeps its target locks while its pods run teardown and upload, then is judged and becomes `aborted` (`stopped by user`). `404` unknown run, `409` already ended or collecting. |
| `POST /runs/{runId}/restart` | Body `{ "rates": [...] }`, one rate per item, and `confirmEnvironment` for production. Checks every guard with the new rates first, so a refused restart leaves the old run running. Then ends the old run as `aborted` and gives its target locks to a new run with the same items, targets, goals and `startedBy`, in one transaction, and replaces the Job. `201` with the new run (`restartedFrom` is the old id), `400`, `404`, `409` already ended, `502` as for `POST /runs`. |

The new run of a restart can start while the old pods still finish teardown after SIGTERM, for a few
seconds. k6 sends no new requests once it gets the signal.

The request body is bounded in the OpenAPI spec (item and target counts, URL, rate, duration and name
lengths). The spec is `app/backend/openapi3.yaml`; a running server shows it at `/docs/api`.

5xx responses hide their message when `NODE_ENV=production`. The reason is stored on the run and
returned by `GET /runs/{runId}`. It may contain Kubernetes API messages (namespace, service account),
which is acceptable because the API is internal-only.

The backend reaches Kubernetes with the pod's service account in a cluster, and with the current
kubeconfig context elsewhere. That account needs to create, list, patch (to resume) and delete Jobs,
to list pods and to create Secrets in the run namespace, and to list Services in each scanned
namespace. It never reads Secrets. In a cluster the chart grants exactly these rights (see
[Deploy with Helm](#deploy-with-helm)); for a backend on your machine, `scripts/dev-kind.sh` creates
the same rights in one Role in the run namespace. The example config scans nothing (`scanNamespaces: []`).

A run namespace belongs to one backend database: the sweep deletes the Jobs of runs it does not know.

Run these from `app/backend`:

- `npm ci`, then `npm run migration:generate-types`: install and generate the Prisma client. Lint and
  `tsc` need the client; `npm test` and `npm run build` generate it themselves.
- `npm test`: unit and integration tests with the 80% coverage thresholds. The integration tests start
  Postgres through Docker Compose on port 62432 and stop it afterwards, and use an in-memory fake
  instead of Kubernetes.
- `npm run test:unit`: unit tests only, no Docker needed.
- `npm run lint`, `npx tsc --noEmit` and `npm run lint:openapi`: lint, type-check and OpenAPI lint.
- `npm run build`: compile to `dist`.

The `backend` job in CI runs install, client generation, lint, type-check, OpenAPI lint, `npm test` and `npm run build`, then `npm ci` and `npm run scenarios:verify` at the root.
The `kind-e2e` job runs `scripts/e2e-kind.sh`.

### Service metrics

The report's "Service side" section shows what the target service itself saw: for each target, its
CPU and memory per pod with their limits, p95 latency, request rate and 5xx rate over the run and one minute after
it, and its container restarts in that window. The backend copies them from the environment's Prometheus about
`results.serviceMetricsDelaySec` (default 90) seconds after the run ends, and keeps them for good, because
Prometheus keeps data for 15 days. A backend restart loses nothing: a periodic check finds runs that ended
and were not copied.

Set `prometheusUrl` on an environment (no trailing slash) to turn it on. The target's URL must be the base URL of a
Service found by a scan, because the backend reads that Service's pod selector and queries the pods that
match it. A target that is not a scanned Service, such as an API added by hand, has no pods to query.

Every pod's own numbers come from what the service publishes, so a service that publishes no
`process_*` and `http_request_duration_seconds` metrics shows "not reported". The series are:

| Series | Meaning |
|---|---|
| CPU | Cores a pod used, averaged over the service's pods; the report's "Each pod" list shows every pod's own |
| Memory | Resident memory of a pod, averaged over its pods |
| CPU and memory limits | The limits of a pod's containers added up (cores, bytes), averaged over the pods; drawn as a dashed line with the peak as a percent of the limit at that moment. A pod with a container that has no limit has none, and a service whose pods have none shows "no limit" (this is not an error) |
| p95 latency | The service's own p95 over all its pods, in ms |
| Requests, 5xx | Requests per second the service served, and the 5xx responses per second among them |
| Restarts | Container restarts of the pods that published metrics in the window (one number) |

Each target gets one status: `ok` (restarts alone may be missing, which the page shows as "Restarts not reported", because kube-state-metrics covers only some namespaces; limits come from it too, so they are missing then as well), `partial` (some other series not reported), `notReported` (the service
publishes none), `notScanned` (the target is not a scanned Service), `notConfigured` (the environment has
no `prometheusUrl`), `unavailable` (Prometheus could not be asked, with the reason; the page then offers
Retry) or `pending` (not copied yet).

## Backend configuration

The backend reads two inputs and one secret at startup (`app/backend/src/containerConfig.ts`):

- The platform file named by `RESTLESS_APP_CONFIG` holds the database, Kubernetes, limits, discovery and
  environments.
  `app/backend/config/app.example.yaml` is a starting point.
- `RESTLESS_DB_PASSWORD` holds the database password. It is never read from the platform file.
- `app/backend/config/default.json`, loaded with [node-config](https://github.com/node-config/node-config),
  holds the server, logging, tracing and OpenAPI settings. These environment variables override it
  (`app/backend/config/custom-environment-variables.json`): `SERVER_PORT`, `LOG_LEVEL`,
  `TELEMETRY_TRACING_ENABLED` (`true` sends traces over OTLP/HTTP) and `TELEMETRY_TRACING_URL` (the
  collector's traces endpoint, `http://localhost:4318/v1/traces` when unset).

Logs are JSON lines on stdout, with one access-log line per request except `/metrics`. When tracing is
on, lines written while a request is handled carry its `trace_id` and `span_id`.

For readable logs locally, pipe the output through `npx pino-pretty`.

`/metrics` serves Prometheus metrics: request durations by method, status code and OpenAPI operation,
and the Node.js process metrics.

It exits when `RESTLESS_APP_CONFIG` or `RESTLESS_DB_PASSWORD` is missing, the platform file or the settings are
invalid, the scenarios directory cannot be loaded, the database does not answer (`database unreachable`) or
Kubernetes does not answer (`kubernetes unreachable`). Scenarios with an invalid manifest are skipped
with a warning.

To run the server, apply the migrations to the database first: `npm run migration:deploy` with
`DATABASE_URL` set to `postgresql://<user>:<password>@<host>:<port>/<database>?schema=restless`. Then start
it with an absolute `RESTLESS_APP_CONFIG`, because `npm start` runs from `dist`:

```bash
RESTLESS_APP_CONFIG=$PWD/config/app.example.yaml RESTLESS_DB_PASSWORD=<password> npm run start:dev
```

## Backend on a local kind cluster

Requirements: Docker, curl and `sha256sum`, on Linux x86_64. The script downloads pinned kind and
kubectl binaries into `.kind/bin` and checks their checksums. On a host that still uses cgroup v1
(`docker info --format '{{.CgroupVersion}}'` prints `1`), it allows cgroup v1 in the kubelet, which
refuses it by default.

```bash
sh scripts/dev-kind.sh
```

It creates or reuses the kind cluster `restless` (set `RESTLESS_KIND_CLUSTER` to change it), then:

- keeps the cluster's admin credentials in `.kind/admin.kubeconfig` and leaves your own kube config
  alone; use it as `KUBECONFIG=.kind/admin.kubeconfig .kind/bin/kubectl --context kind-restless ...`,
- creates the run namespace `restless-runs` and a `target-auth` Secret with a dummy token, which the
  example config passes to pods,
- builds the runner image as `restless-runner:dev` and loads it into kind,
- deploys go-httpbin as the Service `httpbin`,
- writes `.kind/kubeconfig` for a service account that has only the backend's rights (create, list,
  patch and delete Jobs, list pods, create Secrets, list Services), with a token valid for 24 hours,
- prints the kind network's gateway, the address at which pods reach a backend running on your
  machine. Set `results.backendUrl` in the app config to it with the backend's port; the example
  config has `http://172.18.0.1:8080`, the usual address.

It ends by printing the commands that start Postgres and the backend with
`app/backend/config/app.example.yaml`. The backend runs on your machine, outside the cluster, and never
connects to the target itself: the k6 pods do. So the target URL is the Service's cluster DNS name,
`http://httpbin.restless-runs.svc.cluster.local`, and that hostname is what the environment's
`allowedHosts` lists.

`sh scripts/e2e-kind.sh` runs the same setup on its own cluster `restless-e2e`, then runs the backend
inside the cluster, installed by the chart the way a real cluster gets it (see
[Deploy with Helm](#deploy-with-helm)). It builds the app image as `restless-app:dev` and loads it into
kind, starts a test-only Postgres and the `restless-db` Secret in namespace `restless`, installs the chart there
with `helm/ci/kind-values.yaml`, forwards port 18080 (set `RESTLESS_E2E_PORT` to change it) to the `restless`
Service, and checks through the API that:

- (a) a 30-second smoke run ends as `passed`, after its pod uploaded its summary, HTML report, samples
  and exit code; its results hold merged percentiles, its time series has points, and its report
  downloads as an HTML attachment,
- (b) a run over the rate cap is refused with `400` and creates no Job,
- (e) a run with an impossible goal (`p95Ms` 0.001) ends as `failed` with verdict `failed`, its reason names the goal, and the results mark that goal not met,
- (c) a stopped run ends as `aborted` (`stopped by user`), judged from what its pod uploaded, with exit
  code 105, with a verdict and results and its teardown reported (`cleanup` `ok`), and its Job is gone,
- (d) a two-pod run of the read-only `httpbin-get` scenario ends as `passed` on its merged results, with
  both pods' reports stored. It uses the stopped run's target, so it also shows that lock was
  released,
- (f) a scan of `restless-runs` reaches the `httpbin` Service, counts it as a Service without a spec
  (go-httpbin serves none) and makes no API for it; the backend's own API, added by its Service's
  spec URL, shows its endpoints, and `go-httpbin` added by base URL shows its 2 scenarios as `ok` with
  run (d) as its last run,
- (g) a two-pod run of the write-enabled `httpbin` scenario ends as `passed`: both pods' checks of the
  run marker that pod 0's `setup` returned pass, pod 1 reported its load done before pod 0 reported
  its teardown, `cleanup` is `ok`, and the setup data is deleted,
- (h) during a two-pod run a client connected to `/live` sees windows with requests from both pods
  and the `end` event, and the run still ends, and a two-pod breakpoint run with a 1 ms p95 goal is
  stopped by the backend before its duration, ends as `failed` with `breakpointStoppedAt` and a
  breakpoint rate,
- (i) a run in the `metrics` environment, whose target is a stub Service the scan found (the stub also
  answers as that environment's Prometheus with answers recorded from a real one, and reuses the app
  image), has `unavailable` service metrics while the stub's Prometheus answers 503, then `ok` with its
  six series after Retry; a run in `local`, which has no Prometheus URL, shows `notConfigured`,
- (j) a second stub, standing in for a zones API and a deliveries service, is a scenario's source:
  its single zone is listed through the new endpoint, a run on a zone it does not list is
  refused with 400, and a run on the listed zone passes with the source's item count in the
  discovery numbers.

The backend uses the chart's ServiceAccount and Roles, not `.kind/kubeconfig`, so the run also proves
the chart's RBAC. The pods upload their results to the backend's Service. The script also checks the
stored uploads in the database.

It needs helm and the root npm packages (`npm ci`). On failure it prints `helm status`, the logs of
the backend and both init containers, the pod descriptions, the run and result rows, the Jobs and
pods and the events. It deletes the cluster afterwards unless the cluster existed before it ran;
then it uninstalls the release and deletes namespace `restless` instead.

## Deploy with Helm

The chart in `helm/` installs the backend, which also serves the UI, as one Deployment with its
Service, a ConfigMap holding the platform config, a ServiceAccount and its Roles, and a Route
(`cloudProvider.flavor: openshift`) or, for any other flavor, an Ingress when `ingress.enabled` is
true. Before the backend starts, two init containers run in its pod:

- `scenarios` copies `/scenarios` from the runner image (`appConfig.kubernetes.image`, the image
  the runs use) into a volume the backend reads, so the backend applies the same rules as the pods.
  With `appConfig.kubernetes.scenarioImages` set, it copies only the runtime (`_lib`, `_profiles`,
  `_schema` and `version.txt`), and one more init container per listed image, `scenarios-<n>`, adds that image's scenarios;
- `migrate` applies the database migrations.

### Before you install

The chart creates none of these. Check each one; where a command is given, it must succeed:

- helm: `helm version` (https://helm.sh/docs/intro/install/).
- The app image and the runner image in a registry the cluster pulls from. A [release](#releases)
  pushes both to GitHub's container registry (GHCR); to build them yourself, use `app/Dockerfile` and `Dockerfile`,
  both from the repo root.
- The run namespace (`appConfig.kubernetes.namespace`): `oc get ns <run namespace>`.
- The database password Secret in the release namespace, with the key `db.secretKey` (default
  `password`): `oc -n <release namespace> get secret <db.secretName>`.
- Each environment's target auth Secret (`authSecret`) in the run namespace:
  `oc -n <run namespace> get secret <authSecret.name>`. The backend also mounts it from the release
  namespace, to send the token to the sources that declare `auth`; the mount is optional, so
  without that Secret the backend still starts and only such sources fail:
  `oc -n <release namespace> get secret <authSecret.name>`.
- Rights to create Roles and RoleBindings in the run namespace and in every namespace listed in any
  environment's `scanNamespaces`: `oc auth can-i create roles -n <namespace>` and
  `oc auth can-i create rolebindings -n <namespace>`.
- The database itself: the schema and user from the database's owner, reachable from the release
  namespace.

### Values per environment

`helm/values.yaml` holds the defaults but cannot render alone: `db.secretName` is empty, and the
chart stops with a message until it names the Secret. Each environment needs its own values file;
`helm/ci/openshift-values.yaml` and `helm/ci/kubernetes-values.yaml` are examples. Set:

- `cloudProvider.flavor`, `cloudProvider.dockerRegistryUrl` and, when the registry needs one,
  `cloudProvider.imagePullSecretName` (a `global.cloudProvider` value wins over each),
- `image.tag` (empty means `v` plus the chart's `appVersion`),
- `podLabels` and `podAnnotations`, for any labels and annotations your cluster expects on the
  backend pod. They go on the pod only, never on the Deployment's selector,
- `metrics.scrape` (default `true`): adds the `prometheus.io/scrape`, `port` and `path` annotations
  to the pod, so a Prometheus that discovers pods by annotation scrapes the backend's `/metrics`,
- `route.host`, or `ingress.enabled` and `ingress.host`. The platform has no login yet, so anyone
  who reaches the Route can start runs: until it has one, set `route.enabled: false` and open the UI
  with `oc -n <release namespace> port-forward svc/<release> 8080:8080`,
- `db.secretName`, and `db.secretKey` when the key is not `password`,
- `appConfig`: the platform config, with the same keys as `app/backend/config/app.example.yaml`. Set
  `db`, `kubernetes.namespace`, `kubernetes.image` (the runner image with its registry and tag)
  and `environments` (allowed hosts, rate cap, auth Secret, namespaces to scan, and the Prometheus URL for
  [service metrics](#service-metrics)). The chart sets
  `scenariosDir` itself and, when `results.backendUrl` is empty, points it at the release's Service.
  The backend validates this file at startup, so a wrong key stops the pod with a message in its log.

Install, and later upgrade, with:

```bash
helm upgrade --install restless helm -n <release namespace> -f <environment values file> --wait
```

### One replica

The Deployment always has one replica and the `Recreate` strategy, and there is no `replicaCount`
value. Scans and the run watcher are not guarded against a second copy of the backend, and a rolling
update would run two copies during every upgrade. So an upgrade stops the old pod before the new one
starts, and the API and UI are down until the new pod is ready. Jobs already running stay in the
cluster meanwhile.

### Upgrades and the database

`migrate` applies new migrations forward only, before the new backend starts. Nothing rolls them
back: `helm rollback` to an older version starts the older backend against the newer schema.

The database is shared, and its owner controls its backups and maintenance; this chart takes no
backups. Agree the schema, user and backup coverage with them before the first deploy, and make sure
a backup exists before an upgrade that adds migrations (`app/backend/src/db/prisma/migrations`).

### Releases

The app and the runner image are versioned on their own, so a new scenario does not release the
app. release-please keeps one release PR per part on `master`, from the Conventional Commit messages:

| Part | Changes under | Tag | Publishes |
|---|---|---|---|
| App | everything except `scenarios/` | `app-vX.Y.Z` | the image `ghcr.io/<owner>/<repo>:vX.Y.Z` and the chart `oci://ghcr.io/<owner>/charts/restless:X.Y.Z` |
| Scenarios | `scenarios/` | `scenarios-vX.Y.Z` | the image `ghcr.io/<owner>/<repo>-runner:vX.Y.Z` |

`<owner>` is the repo's owner in lower case and `<repo>` the repo's name. Merging a release PR tags
the release, and the same workflow then builds and pushes that part to GHCR with its own
`GITHUB_TOKEN`, so no secret is needed. Turn on "Allow GitHub Actions to create and approve pull
requests" in the repo's Actions settings, or release-please can't open its PRs. Pull requests it opens
don't start CI by themselves; close and reopen one to run the checks. Pushing a tag by hand also
builds that part. Check each package's visibility on GitHub: a cluster pulls a private
package only with a pull secret (`cloudProvider.imagePullSecretName`).

The chart's `image.tag` defaults to its own version, but the runner image moves on its own: set
`appConfig.kubernetes.image` to the scenarios version to run, with its tag.
Run pods pull that image every time (`Always`), so a tag you rebuild, such as `:master`, never runs an
older build a node has cached. An image pinned by digest (`@sha256:...`) is pulled only when missing.
Set `appConfig.kubernetes.imagePullPolicy` to override this, as the kind setup does for its locally
loaded image.

The root `Dockerfile`, `docker/`, `package.json`, `package-lock.json`, `vitest.config.js` and `scripts/`
belong to the runner image but sit outside `scenarios/`, so a change there releases the app; follow it
with a `scenarios/` change to release the runner image.

### Scenario images

`appConfig.kubernetes.scenarioImages` is an optional list of images whose scenarios the platform runs.
At pod start, in both the run pods and the backend pod, an init container runs the runtime from
`kubernetes.image` and one loader per listed image into a shared folder, and the pod uses that folder as
its scenarios folder. A list that is empty or unset runs the scenarios inside `kubernetes.image`, as before.
The loader refuses an image whose scenario name, or repository name, is already loaded.
Run pods set no image pull secret, so every listed image must come from a registry the run namespace
can already pull from.

Build a scenario image `FROM` the runner image with `docker/scenario-repo.Dockerfile`. Its build context
holds `restless-scenarios.yaml`, `_registry.<repo>.js` (from
`node scripts/build-registry.mjs --root <scenarios folder> --out <file>`) and a `scenarios/` folder.
The marker file `restless-scenarios.yaml` has three fields: `name` (the repo's name), `gitUrl` (where its
code lives, shown as a link in the UI) and `runner` (the runner version it was built for, such as `0.1.0`).
The loader keeps each repo's marker and scenario list in `_repos/` in the scenarios folder. Build the image with:

```bash
docker build -f docker/scenario-repo.Dockerfile --build-arg RUNNER=<runner image> -t <image> <context>
```

`scripts/e2e-kind.sh` builds one this way for its kind run.

The backend reads `_repos/` at start and refuses to start when a repo's `runner` has a different major
or minor version than `scenarios/version.txt`, the runner's own version (patch versions may differ).
That keeps a repo built for an older runner from running against a newer one. `GET /repos` lists the
loaded repos, and each scenario in `GET /scenarios` says which repo it comes from.

### Scenario repos

Scenarios live in scenario repos outside this one; this repo keeps the runner and the platform's examples. The
runner image (`restless-runner`, published as `ghcr.io/<owner>/<repo>-runner`) carries node and the tool scripts at
`/restless/tools` next to k6, so a scenario repo's CI needs nothing else. It runs these there:

- `node scripts/verify-scenarios.mjs --repo <repo>` checks a repo's scenarios, and
  `node scripts/test-repo.mjs --repo <repo>` runs its tests.
- `node scripts/skills/changed.mjs --repo <repo>` lists the scenarios a change affects.

`node scripts/new-scenario-repo.mjs <dir> --name <name> --git-url <url>` writes an empty scenario repo: the marker, a
Dockerfile, a CI workflow, a README and a `.gitignore`, pinned to the runner version in `scenarios/version.txt`.
The scenario skills pick the repo to write to, or offer to create one.

To try a repo on a local kind cluster, run `sh scripts/dev-kind.sh --repo <repo>` (repeat it for several repos). It
needs node on the host (`command -v node`) to build each repo's registry. It builds each repo's image on the local
runner image, loads it into kind, stacks the repos into `.kind/stack/` and prints the `scenariosDir` and
`scenarioImages` lines for the app config. The marker's `runner` value is kept, so a repo built for another runner
version is refused by the backend at start, as it would be in a deployment. A repo whose `scenarios/` or `tests/`
holds a symbolic link is refused. Without `--repo` nothing changes.

## Web UI

A React and MUI app in `app/frontend`: the API catalog per environment (status of each API's
scenarios, "Scan now", "Add API" and the skill command to copy), a form to start a run, a live page
(the run's state polled every 2 seconds, and live numbers, see below), a report with goals, charts, a "Download report" button and an "Export requests" button, and the
run history. "Export requests" saves every load request the pods sent as one gzip file (see "Request export"), with a line under it saying
how many requests were recorded and, when the log has gaps, which pods are missing or that the storage budget was full; it is not shown
for a run without a request log. "Download report" saves the report as one HTML file that opens offline and follows the
reader's light or dark setting, with every section open and without hover tooltips. Its charts keep
the shape they had when saved, so a file saved on a wide screen shows short charts on a phone. The pods' own k6 HTML reports stay
available from the API (`GET /runs/{runId}/pods/{pod}/report`) until they expire. It follows the OS light or dark setting and works at phone width.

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

Requirements: Node as above (`node --version` must print the version in `.nvmrc`).

- Build: `npm ci && npm run build` in `app/frontend`. The backend serves `app/frontend/dist` from
  the same origin, so open `http://localhost:8080/` once the backend runs (set `RESTLESS_UI_DIR` to serve
  another directory). The backend serves no UI when the directory has no `index.html`.
- Develop: `npm run dev` in `app/frontend` serves the app with hot reload and proxies the API to
  `http://localhost:8080`.
- Check: `npm run typecheck`, `npm test` (Vitest, pure logic only) and `npm run build`. The `frontend`
  job in CI runs the same.

Limits of this version: time series charts appear once a run has been collected, and each
scenario's target URL is typed in the run form (the last value is remembered in the browser).
