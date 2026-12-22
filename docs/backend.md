# RESTless backend

How the backend in `app/backend` works: what it serves, how it judges a run, how it is configured, and how to run it
against a local kind cluster. Read it when you run or change the backend; to deploy it, see [deploy.md](deploy.md).

## Contents

- [Backend](#backend)
  - [Service metrics](#service-metrics)
- [Backend configuration](#backend-configuration)
- [Backend on a local kind cluster](#backend-on-a-local-kind-cluster)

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
After a run, `GET /runs/{id}` gives each pod's measured `memoryPerVuMi` in `podResults`, worked out the same way:
its peak memory less `podBaseMemoryMi`, over the most VUs it had.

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
A Service without a spec can also be a run's target without being added: a scenario's manifest selects it by its
labels (see [Target URLs](scenarios.md#target-urls)).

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
  1 MiB). The other pods poll `GET /runs/{runId}/pods/{pod}/setup` every 2 seconds for at most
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
| `GET /environments/{environment}/scenarios/{scenario}/targets` | `{ targets, errors }`: per target of the scenario (its `service` and each source's `api`), the base URLs the run form offers, those of the catalog API's current instances first, then those of the Services its manifest's `targets` selects in `scanNamespaces` (see [Target URLs](scenarios.md#target-urls)), only on `allowedHosts`. `errors` names the namespaces whose Services could not be listed; the other URLs are still listed. `404` for an unknown environment or scenario |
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
[Deploy with Helm](deploy.md#deploy-with-helm)); for a backend on your machine, `scripts/dev-kind.sh` creates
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

Set `prometheusUrl` on an environment (no trailing slash) to turn it on. The target's URL must be a Service's
in-cluster address (`http://<service>.<namespace>.svc.cluster.local[:<port>]`, or `https://`) in one of the
environment's `scanNamespaces`, because the backend reads that Service's pod selector and queries the pods that
match it. The port must be one the Service exposes; without one it is 80 for `http` and 443 for `https`. Unlike
the catalog scan, the Service does not have to serve an API spec. A target at any other address (a Route, an API
added by hand), or one whose Service is not in the cluster, has no pods to query and shows `notScanned` with the
reason.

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
publishes none), `notScanned` (no Service in a scanned namespace matches the target's address and port), `notConfigured` (the environment has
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
[Deploy with Helm](deploy.md#deploy-with-helm)). It builds the app image as `restless-app:dev` and loads it into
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
