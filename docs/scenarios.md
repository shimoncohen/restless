# Writing scenarios

How a scenario is written and run: its files, random values and request mix, values read from another service, run
configs, load profiles and goals, the checks that keep scenarios valid, and what a local run leaves behind. Scenarios
live in scenario repos; see [Your first scenario repo](../README.md#your-first-scenario-repo) to start one.

## Contents

- [Writing a scenario](#writing-a-scenario)
  - [Flows from browser recordings](#flows-from-browser-recordings)
  - [Random values, samplers and the request mix](#random-values-samplers-and-the-request-mix)
  - [Values from another service](#values-from-another-service)
  - [Target URLs](#target-urls)
- [Run configs](#run-configs)
- [Profiles and goals](#profiles-and-goals)
- [Checks](#checks)
- [Local run results](#local-run-results)

## Writing a scenario

A scenario lives in `scenarios/<name>/` of a scenario repo, not of the platform repo. This repo's own `scenarios/`
folder holds the platform's examples and the runtime (`_lib`, `_profiles`, `_schema`, `_suites`), so use them as models.
To start a scenario repo, see [Your first scenario repo](../README.md#your-first-scenario-repo). The commands below run
from a checkout of this repo, after `npm ci`; `<repo>` is the path of the scenario repo.

1. Create `scenarios/<name>/manifest.yaml` in the scenario repo (schema: `scenarios/_schema/manifest.schema.json` in
   this repo; example: `scenarios/httpbin/manifest.yaml`).
2. Create `scenarios/<name>/requests.js` exporting `iterate(ctx, data)`, and optionally
   `setup(ctx)` and `teardown(ctx, data)`. Send requests with `ctx.get`, `ctx.head` and
   `ctx.send(method, path, body, params)`; they add the target URL, the auth token and the run ID.
   Check responses with `ctx.check(value, { name: fn })`: it is k6's `check` and also feeds the run
   page's live check rate per item. Importing `check` from `'k6'` in a scenario is not allowed, and
   the verify command fails it.
3. Writes (`ctx.send`) are refused when the manifest's `writeEnabled` is empty. Once it lists any
   write, every `ctx.send` in that scenario is allowed, so keep write scenarios to the endpoints
   they list. A scenario that enables writes must export `teardown`.
   In a run on several pods, `setup` and `teardown` still run once (see "Setup and teardown on
   several pods" under [Backend](backend.md#backend)). What `setup` returns
   is stored in the backend while the run is active, so it must not hold secrets and must stay
   under 1 MiB as JSON.
4. Check the repo with `node scripts/verify-scenarios.mjs --repo <repo>` and run its tests with
   `node scripts/test-repo.mjs --repo <repo>`. The scenario repo's image build writes its registry itself.
   In this repo's own `scenarios/`, run `npm run scenarios:registry` and then `npm run scenarios:verify` instead.

Generated code in `requests.js` sits between `// restless:begin <key>` and `// restless:end <key>` marker
comments, one section per endpoint (`GET /pets/{petId}`) or a name (`mix`, `flow`). `update-stale-scenarios`
rewrites only those sections, so edits outside them are kept. The verify command checks that the
markers pair up and that each endpoint section is in the manifest's `endpoints`.

### Flows from browser recordings

A flow replays calls in a fixed order, passing values from one answer to the next request: create an order, then
fetch it by the id the first answer returned. Its `requests.js` has a `flow` section holding `iterate`, which calls the
endpoint sections in order, and its manifest sets `flowSteps` to the number of requests one flow sends. The verify
command fails a flow section without `flowSteps`, `flowSteps` without a flow section, and `flowSteps` with a `sampler`.

A run's rate stays in requests per second for a flow too: the run spreads each flow over `flowSteps` seconds, so a
3-step flow at rate 6 starts 2 flows a second, and the environment's rate limit and the pod count work as for any
scenario. At a low rate the requests of one flow go out together rather than evenly.

`/generate-scenarios` writes a flow from a HAR recording. Record against a test environment, in Chrome's DevTools
(Network tab, Export HAR, which leaves out cookies and the `Authorization` header) or with
[k6 Studio](https://github.com/grafana/k6-studio). `node scripts/skills/har.mjs --flow <file> <base URL>` lists the
recorded calls in order and links each value a call reuses to the answer it came from, without printing the reused
value;
the skill asks you to confirm each link. A flow that writes is a write scenario (`writeEnabled`, `teardown`), even
when some of its steps read. Don't commit the HAR file.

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
that turn the answer into items: `items` (a list; one object counts as a one-item list, and a missing last key
under an object, as XML converted to JSON gives for zero records, counts as no items), `id`, `label` and `fields`. A path is dotted names and `[index]`, such as `data.zones[0].id`; names with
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

### Target URLs

The run form and the smoke-run skill offer each target the base URLs of the current instances of the catalog API
with its name. The scan catalogs only Services that serve a spec, so for a service without one (a plain gateway, a
catalog server) the manifest can select its Kubernetes Services under `targets`, keyed by the manifest's `service`
or a source's `api`:

```yaml
service: my-gateway
targets:
  my-gateway:
    labels:
      app.kubernetes.io/name: my-gateway
  my-catalog:
    labels:
      app.kubernetes.io/name: nginx
    name: "*catalog-nginx*"
```

Each entry takes `labels`, required and with at least one label, and optional `name` and `port`; any other key fails
the manifest. A Service is selected when it has every listed label with exactly that value and, when `name` is set, its
whole name fits the pattern. The pattern is case-sensitive, `*` matches any text including none, and every other
character matches only itself.

`port` is a port name such as `http-api` (a non-empty string, matched exactly, so `"8080"` is a name) or a port number
(an integer from 1 to 65535). A Service often has a second port, such as `metrics`, next to the main one; setting
`port` offers only the URL of the Service port with that name or number, and a selected Service without such a port
gives no URL. It limits only the selected Services' URLs, not the catalog's.

The selected Services of the environment's `scanNamespaces` add their base URLs after the catalog's, one per TCP port
(only the one named by `port`, when set): ports named `http` or `https` first, then the rest in the Service's order.
Only URLs on the environment's `allowedHosts` are offered. Without a `targets` entry, a target is offered only the
catalog's URLs, as before. The run form fills in a target that is offered exactly one URL and has no value yet;
otherwise it lists the URLs to pick from, or the URL is typed.

A `targets` key that is neither the `service` nor a source's `api` fails the manifest: `npm run scenarios:verify`
reports it, and the backend skips the scenario with a warning.

## Run configs

A run config is JSON passed to k6 as `RESTLESS_RUN`; see `examples/`. `targets` maps each scenario's name,
and each source's `api`, to an http(s) base URL (unlike a manifest's `targets`, which selects Services), `safety` sets the abort limits (`errorRate` from 0 to 1, `p99Ms`), judged on the load's requests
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

- `npm test`: unit tests. Some of them run `scenarios:verify`, so they need the backend build described below.
- `npm run scenarios:verify`: manifests, registry freshness, generated sections, that each
  `openapi` scenario's `specHash` is the hash of its `spec.snapshot.json`, that the backend's own
  scenario source lists every scenario, profiles, suites, and a `k6 inspect --execution-requirements`
  of every scenario and of every profile. It loads the backend's build
  (`app/backend/dist/scenarios/scenarioSource.js`), so run `npm ci && npm run build` in
  `app/backend` first, and again after backend changes; it warns when the build is older than
  `app/backend/src/scenarios`. It uses Docker (`DOCKER_BIN` names another docker binary) unless
  `K6_BIN` points to a local k6, and reports a missing docker or k6 once. CI runs it on every PR, in
  the `backend` job after the build.
- `npm run test:e2e`: runs the passing, failing and flow examples through Compose and checks the
  exit codes, the result files, the goal verdicts and that a flow's rate counts requests.
- `npx vitest run tests/helm` (part of `npm test`): renders the chart with each file in `helm/ci` and
  checks its invariants (one replica, init container order, the RBAC rules, Route or Ingress, labels)
  and that the rendered config passes the backend's own validation. It needs helm and the backend
  build, and is skipped with a warning when helm is missing, except in CI. CI runs it in the `chart`
  job, which also runs `helm lint --strict` with each file in `helm/ci` and builds the app image.
- `sh scripts/e2e-kind.sh`: installs the chart into a kind cluster and checks the running backend
  through its API; see [Backend on a local kind cluster](backend.md#backend-on-a-local-kind-cluster).

## Local run results

`sh scripts/run-local.sh examples/httpbin-pass.json` starts an echo service (go-httpbin), waits until it answers, and
runs the scenario in the runner image. Stop the echo service afterwards with `docker compose down`. Results land in
`results/`:

- `summary.json`: the k6 summary, including each goal's pass or fail.
- `report.html`: the k6 report, to open in a browser. k6 skips it for runs shorter than about 20 s.
- `samples.csv.gz`: every request sample, used later to merge results across pods.
- `exit_code`: `0` all goals met, `99` a goal failed, `105` stopped, `107` script error. Any other
  code is an error. If the results directory cannot be created, the container exits 1 without an
  `exit_code` file.

The last lines of the run's output list every failed goal (`goal failed: <metric> <rule>`). While a
run is going, the live k6 dashboard is at http://localhost:5665.
