#!/bin/sh
# Needs helm and the root npm packages (npm ci).
set -eu
cd "$(dirname "$0")/.."
repo="$PWD"
. scripts/lib/scenario-image.sh

export RESTLESS_KIND_CLUSTER="${RESTLESS_KIND_CLUSTER:-restless-e2e}"
context="kind-$RESTLESS_KIND_CLUSTER"
namespace=restless-runs
# The release, its Postgres and the DB Secret; helm/ci/kind-values.yaml names them.
release_ns=restless
# Where the stub of check i runs; the chart grants `list services` there because the metrics environment scans it.
stub_ns=restless-metrics
port="${RESTLESS_E2E_PORT:-18080}"
base="http://localhost:$port"
backend_url="http://restless.$release_ns.svc.cluster.local:8080"
app_image=restless-app:dev
examples_image=restless-examples:dev
# Under the repo: a snap-confined docker cannot read the system temp folder.
examples_ctx="$repo/.kind/tmp/examples-ctx"
archive="$repo/.kind/tmp/restless-app.tar"
work="$(mktemp -d)"
export KUBECONFIG="$repo/.kind/admin.kubeconfig"
own_kubeconfig="$HOME/.kube/config"
own_contexts() {
  [ -f "$own_kubeconfig" ] || return 0
  grep -E '^current-context:' "$own_kubeconfig" || true
  sed -n '/^contexts:/,/^[^ -]/p' "$own_kubeconfig" | grep -E '^  name:' || true
}
own_before="$(own_contexts)"
existed=false
if [ -x .kind/bin/kind ] && .kind/bin/kind get clusters 2>/dev/null | grep -qx "$RESTLESS_KIND_CLUSTER"; then existed=true; fi

cleanup() {
  set +e
  [ -n "${forward:-}" ] && kill "$forward" 2>/dev/null
  rm -rf "$archive" "$examples_ctx"
  if [ "$existed" = true ]; then
    helm --kube-context "$context" -n "$release_ns" uninstall restless --wait >/dev/null 2>&1
    .kind/bin/kubectl --context "$context" delete namespace "$release_ns" "$stub_ns" --ignore-not-found >/dev/null 2>&1
  else
    .kind/bin/kind delete cluster --name "$RESTLESS_KIND_CLUSTER" >/dev/null 2>&1
  fi
  rm -rf "$work"
  if [ "$(own_contexts)" != "$own_before" ]; then
    echo "FAIL the run changed the contexts in $own_kubeconfig"
    exit 1
  fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM

diagnose() {
  set +e
  [ -x .kind/bin/kubectl ] || { echo "(no kubectl)"; return 0; }
  kc() { .kind/bin/kubectl --context "$context" "$@" 2>&1 | cut -c1-300 || true; }
  echo "--- port-forward log"
  cat "$work/port-forward.log" 2>/dev/null || echo "(no port-forward log)"
  echo "--- helm status"
  helm --kube-context "$context" -n "$release_ns" status restless 2>&1 | cut -c1-300
  for c in scenarios migrate backend; do
    echo "--- $c container log (last 60 lines)"
    kc -n "$release_ns" logs deploy/restless -c "$c" --tail=60
  done
  echo "--- kubectl describe pods (namespace $release_ns)"
  kc -n "$release_ns" describe pods | tail -n 80
  echo "--- metrics stub log (last 40 lines)"
  kc -n "$stub_ns" logs deploy/metrics-stub --tail=40
  echo "--- runs and results"
  kc -n "$release_ns" exec deploy/postgres -- psql -U restless -d restless -c "select id, state, reason, verdict, incomplete, exit_codes from restless.runs order by created_at"
  kc -n "$release_ns" exec deploy/postgres -- psql -U restless -d restless -c "select run_id, item, requests, errors, error_rate, achieved_rate, p95_ms, goals from restless.run_results order by run_id, item"
  echo "--- kubectl get jobs,pods -A -o wide"
  kc get jobs,pods -A -o wide
  echo "--- kubectl describe pods (namespace $namespace)"
  kc -n "$namespace" describe pods | tail -n 150
  echo "--- events (namespace $namespace)"
  kc -n "$namespace" get events --sort-by=.lastTimestamp | tail -n 40
  return 0
}

fail() {
  echo "FAIL $1"
  diagnose
  exit 1
}

command -v helm >/dev/null || { echo "FAIL helm is not installed"; exit 1; }
sh scripts/dev-kind.sh >"$work/dev-kind.log" 2>&1 || { tail -n 40 "$work/dev-kind.log"; fail "dev-kind.sh"; }
export PATH="$repo/.kind/bin:$PATH"
k() { kubectl --context "$context" -n "$namespace" "$@"; }
kr() { kubectl --context "$context" -n "$release_ns" "$@"; }

docker build --provenance=false --sbom=false -f app/Dockerfile -t "$app_image" . >"$work/app-build.log" 2>&1 \
  || { tail -n 30 "$work/app-build.log"; fail "app image build"; }
docker save --platform linux/amd64 -o "$archive" "$app_image" || fail "docker save $app_image"
kind load image-archive --name "$RESTLESS_KIND_CLUSTER" "$archive" >/dev/null || fail "loading $app_image into kind"
rm -f "$archive"

# The runs stack this image onto the runtime; the e2e's scenarios live only here, so the stacked folder is what it proves.
rm -rf "$examples_ctx"
mkdir -p "$examples_ctx/scenarios"
for scenario in httpbin httpbin-get deliveries-api-writes; do cp -r "scenarios/$scenario" "$examples_ctx/scenarios/$scenario"; done
build_scenario_image "$examples_ctx" examples https://example.com/examples.git "$examples_image" \
  >"$work/examples-build.log" 2>&1 || { tail -n 30 "$work/examples-build.log"; fail "examples image build"; }
docker save --platform linux/amd64 -o "$archive" "$examples_image" || fail "docker save $examples_image"
kind load image-archive --name "$RESTLESS_KIND_CLUSTER" "$archive" >/dev/null || fail "loading $examples_image into kind"
rm -f "$archive"

kubectl --context "$context" create namespace "$release_ns" --dry-run=client -o yaml | kubectl --context "$context" apply -f - >/dev/null
kr create secret generic restless-db --from-literal=password=restless --dry-run=client -o yaml | kr apply -f - >/dev/null
kr apply -f - >/dev/null <<EOF
apiVersion: apps/v1
kind: Deployment
metadata:
  name: postgres
spec:
  selector:
    matchLabels: { app: postgres }
  template:
    metadata:
      labels: { app: postgres }
    spec:
      containers:
        - name: postgres
          image: postgres:17.10-alpine
          env:
            - { name: POSTGRES_USER, value: restless }
            - { name: POSTGRES_DB, value: restless }
            - name: POSTGRES_PASSWORD
              valueFrom: { secretKeyRef: { name: restless-db, key: password } }
          ports: [{ containerPort: 5432 }]
          # Over TCP: the image's init server answers on the Unix socket before the real server starts.
          readinessProbe:
            exec: { command: [pg_isready, -h, 127.0.0.1, -U, restless, -d, restless] }
            periodSeconds: 2
          volumeMounts: [{ name: data, mountPath: /var/lib/postgresql/data }]
      volumes: [{ name: data, emptyDir: {} }]
---
apiVersion: v1
kind: Service
metadata:
  name: postgres
spec:
  selector: { app: postgres }
  ports: [{ port: 5432 }]
EOF
kr rollout status deployment/postgres --timeout=120s >/dev/null || fail "postgres did not start"

# The stub reuses the app image, which is already in kind, so check i pulls nothing.
kubectl --context "$context" create namespace "$stub_ns" --dry-run=client -o yaml | kubectl --context "$context" apply -f - >/dev/null
mkdir "$work/stub"
cp scripts/e2e/metrics-stub.mjs "$work/stub/server.mjs"
cp app/backend/tests/fixtures/specs/petstore.json "$work/stub/spec.json"
for name in cpu memory restarts p95Ms rate errors5xx; do cp "app/backend/tests/fixtures/prometheus/orders-api/$name.json" "$work/stub/$name.json"; done
ks() { kubectl --context "$context" -n "$stub_ns" "$@"; }
ks create configmap metrics-stub --from-file="$work/stub" --dry-run=client -o yaml | ks apply -f - >/dev/null
ks apply -f - >/dev/null <<EOF
apiVersion: apps/v1
kind: Deployment
metadata:
  name: metrics-stub
spec:
  selector:
    matchLabels: { app.kubernetes.io/name: metrics-stub, app.kubernetes.io/instance: e2e }
  template:
    metadata:
      labels: { app.kubernetes.io/name: metrics-stub, app.kubernetes.io/instance: e2e }
    spec:
      containers:
        - name: stub
          image: $app_image
          imagePullPolicy: IfNotPresent
          command: [node, /stub/server.mjs]
          ports: [{ containerPort: 8080 }]
          readinessProbe:
            httpGet: { path: /liveness, port: 8080 }
          volumeMounts: [{ name: stub, mountPath: /stub }]
      volumes: [{ name: stub, configMap: { name: metrics-stub } }]
---
apiVersion: v1
kind: Service
metadata:
  name: metrics-stub
spec:
  selector: { app.kubernetes.io/name: metrics-stub, app.kubernetes.io/instance: e2e }
  ports: [{ port: 8080 }]
EOF
ks rollout status deployment/metrics-stub --timeout=120s >/dev/null || fail "the metrics stub did not start"

mkdir "$work/catalog"
cp scripts/e2e/catalog-stub.mjs "$work/catalog/server.mjs"
ks create configmap catalog-stub --from-file="$work/catalog" --dry-run=client -o yaml | ks apply -f - >/dev/null
ks apply -f - >/dev/null <<EOF
apiVersion: apps/v1
kind: Deployment
metadata:
  name: catalog-stub
spec:
  selector:
    matchLabels: { app.kubernetes.io/name: catalog-stub, app.kubernetes.io/instance: e2e }
  template:
    metadata:
      labels: { app.kubernetes.io/name: catalog-stub, app.kubernetes.io/instance: e2e }
    spec:
      containers:
        - name: stub
          image: $app_image
          imagePullPolicy: IfNotPresent
          command: [node, /stub/server.mjs]
          ports: [{ containerPort: 8080 }]
          readinessProbe:
            httpGet: { path: /liveness, port: 8080 }
          volumeMounts: [{ name: stub, mountPath: /stub }]
      volumes: [{ name: stub, configMap: { name: catalog-stub } }]
---
apiVersion: v1
kind: Service
metadata:
  name: catalog-stub
spec:
  selector: { app.kubernetes.io/name: catalog-stub, app.kubernetes.io/instance: e2e }
  ports: [{ port: 8080 }]
EOF
ks rollout status deployment/catalog-stub --timeout=120s >/dev/null || fail "the catalog stub did not start"

helm --kube-context "$context" -n "$release_ns" install restless helm -f helm/ci/kind-values.yaml --wait --timeout 5m \
  >"$work/helm.log" 2>&1 || { tail -n 20 "$work/helm.log"; fail "helm install"; }
kr port-forward svc/restless "$port:8080" >"$work/port-forward.log" 2>&1 &
forward=$!
i=0
until curl -fs --max-time 3 -o /dev/null "$base/liveness"; do
  i=$((i + 1)); [ "$i" -ge 30 ] && { cat "$work/port-forward.log"; fail "the backend did not answer through the port-forward"; }
  sleep 1
done

# api METHOD PATH [BODY]: prints the status code; the body is in $work/body.
api() {
  curl -sS -o "$work/body" -w '%{http_code}' -X "$1" -H 'content-type: application/json' "$base$2" ${3:+-d "$3"}
}
field() {
  node -e 'const v = process.argv[2].split(".").reduce((o, k) => o?.[k], JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))); console.log(typeof v === "string" ? v : JSON.stringify(v))' "$work/body" "$1"
}
start_run() {
  code="$(api POST /runs "$1")" || fail "POST /runs request failed"
  [ "$code" = 201 ] || fail "POST /runs answered $code: $(cat "$work/body")"
  id="$(field id)" || fail "no run id in: $(cat "$work/body")"
}
wait_state() {
  i=0
  while :; do
    api GET "/runs/$1" >/dev/null || fail "GET /runs/$1 request failed"
    state="$(field state)" || fail "bad response for run $1: $(cat "$work/body")"
    [ "$state" = "$2" ] && return
    case "$state" in passed | failed | aborted | error) fail "run $1 ended as $state ($(field reason)), expected $2" ;; esac
    i=$((i + 1)); [ "$i" -ge "$3" ] && fail "run $1 still $state after $3 s, expected $2: $(cat "$work/body")"
    sleep 1
  done
}
expect_field() {
  got="$(field "$1")" || fail "bad response reading $1: $(cat "$work/body")"
  [ "$got" = "$2" ] || fail "$1 is $got, expected $2"
}
job_count() { k get jobs -l restless/run-id -o name | wc -l; }
expect_number() {
  got="$(field "$1")" || fail "bad response reading $1: $(cat "$work/body")"
  node -e 'process.exit(Number(process.argv[1]) > 0 ? 0 : 1)' "$got" || fail "$1 is $got, expected a number above 0"
}
results() { api GET "/runs/$1/results" >/dev/null || fail "GET /runs/$1/results request failed"; }
sql() { kr exec deploy/postgres -- psql -U restless -d restless -tAc "$1"; }
# expect_uploads RUN PODS FILES: each pod's reported exit code ("pod:code,...") and stored files ("pod:kind,...").
expect_uploads() {
  got="$(sql "select string_agg(pod || ':' || exit_code, ',' order by pod) from restless.run_pods where run_id = '$1'")" \
    || fail "could not read run_pods"
  [ "$got" = "$2" ] || fail "run $1 pods reported \"$got\", expected \"$2\""
  got="$(sql "select string_agg(pod || ':' || kind, ',' order by pod, kind) from restless.run_artifacts where run_id = '$1'")" \
    || fail "could not read run_artifacts"
  [ "$got" = "$3" ] || fail "run $1 uploaded \"$got\", expected \"$3\""
}
item() { echo "{\"scenario\":\"$1\",\"profile\":\"$2\",\"rate\":$3,\"durationSec\":$4}"; }
run_body() { echo "{\"environment\":\"local\",\"items\":[$1],\"targets\":{\"$2\":\"http://httpbin.$namespace.svc.cluster.local\"},\"startedBy\":\"e2e-kind\"}"; }

# 30 s, because k6 skips the HTML report of a shorter run.
start_run "$(run_body "$(item httpbin-get smoke 2 30)" httpbin-get)"
wait_state "$id" passed 180
expect_field exitCodes '[0]'
# The samples are deleted once merged; the summary, the report and the requests export stay.
expect_uploads "$id" 0:0 0:summary,0:report,0:requests
expect_field verdict passed
smoke_run="$id"
results "$id"
expect_field results.0.item 0
expect_number results.0.requests
expect_number results.0.p95Ms
expect_field results.1.item null
code="$(api GET "/runs/$id/timeseries")" || fail "timeseries request failed"
[ "$code" = 200 ] || fail "the time series answered $code: $(cat "$work/body")"
expect_number total
code="$(curl -sS --compressed -D "$work/report.headers" -o "$work/report.html" -w '%{http_code}' "$base/runs/$id/pods/0/report")" || fail "report request failed"
[ "$code" = 200 ] || fail "the report answered $code"
grep -qi '^content-disposition: attachment' "$work/report.headers" || fail "the report is not an attachment: $(cat "$work/report.headers")"
grep -qi '<html' "$work/report.html" || fail "the report is not HTML: $(head -c 200 "$work/report.html")"
code="$(curl -sS -o "$work/requests.gz" -w '%{http_code}' "$base/runs/$id/requests")" || fail "requests request failed"
[ "$code" = 200 ] || fail "the request export answered $code"
gzip -dc "$work/requests.gz" > "$work/requests.ndjson"
node scripts/e2e/check-request-lines.mjs "$work/requests.ndjson" || fail "the request export is malformed"
echo "ok   a smoke run passed: its pod uploaded its files and exit code, the results hold merged percentiles, the report and the request export download with well-formed request lines"

before="$(job_count)"
code="$(api POST /runs "$(run_body "$(item httpbin-get load 1000 30)" httpbin-get)")" || fail "over-cap POST /runs request failed"
[ "$code" = 400 ] || fail "an over-cap run answered $code, expected 400: $(cat "$work/body")"
grep -q 'over the local limit of 100 req/s' "$work/body" || fail "the refusal does not name the rate cap: $(cat "$work/body")"
[ "$(job_count)" = "$before" ] || fail "a refused run created a Job"
echo "ok   b a run over the rate cap was refused with 400 and created no Job"

start_run "$(run_body '{"scenario":"httpbin-get","profile":"smoke","rate":2,"durationSec":10,"goals":{"p95Ms":0.001}}' httpbin-get)"
wait_state "$id" failed 180
expect_field verdict failed
reason="$(field reason)" || fail "no reason on the failed run"
case "$reason" in "failed goals: "*"item 0 p95Ms was "*", goal 0.001"*) ;; *) fail "the reason does not name the failed goal: $reason" ;; esac
results "$id"
expect_field results.0.goals.0.ok false
echo "ok   e a run with an impossible goal failed, naming the goal: $reason"

start_run "$(run_body "$(item httpbin soak 5 600)" httpbin)"
wait_state "$id" running 180
# A completed iteration in k6's progress line proves requests were sent; the pod log needs no backend RBAC.
job="$(k get jobs -l "restless/run-id=$id" -o name)" || fail "could not find the Job of the stopped run"
i=0
until k logs "$job" --all-containers 2>/dev/null | grep -Eq '[1-9][0-9]* complete and'; do
  i=$((i + 1)); [ "$i" -ge 60 ] && fail "the stopped run sent no request within 60 s: $(k logs "$job" --all-containers --tail=5 2>&1 | cut -c1-200)"
  sleep 1
done
code="$(api POST "/runs/$id/stop")" || fail "stop request failed"
[ "$code" = 202 ] || fail "stop answered $code"
wait_state "$id" aborted 120
expect_field reason 'stopped by user'
# The pods were gone before the backend saw their exit, so the exit code is the one the pod uploaded.
expect_field exitCodes '[105]'
expect_uploads "$id" 0:105 0:summary,0:requests
verdict="$(field verdict)" || fail "no verdict on the stopped run"
case "$verdict" in passed | failed) ;; *) fail "the stopped run was not judged: verdict $verdict" ;; esac
results "$id"
expect_number results.0.requests
expect_field cleanup.status ok
left="$(k get jobs -l "restless/run-id=$id" -o name)" || fail "could not list Jobs of the stopped run"
[ -z "$left" ] || fail "the Job of the stopped run still exists: $left"
echo "ok   c a stopped run ended as aborted (stopped by user), judged from its upload as $verdict, with exit code 105, reported its teardown, and its Job is gone"

start_run "$(run_body "$(item httpbin-get load 20 30)" httpbin-get)"
expect_field pods 2
wait_state "$id" passed 180
expect_field exitCodes '[0,0]'
expect_uploads "$id" 0:0,1:0 0:summary,0:report,0:requests,1:summary,1:report,1:requests
results "$id"
expect_number results.0.requests
expect_number results.0.p95Ms
expect_number results.0.achievedRate
echo "ok   d a two-pod run passed on its merged results; it took the stopped run's target, so that lock was released"

code="$(api POST /environments/local/scan)" || fail "scan request failed"
[ "$code" = 200 ] || fail "the scan answered $code: $(cat "$work/body")"
expect_field errors '[]'
# The backend reaches the httpbin Service, but go-httpbin serves no spec, so the scan only counts it.
expect_field apis '[]'
expect_field servicesWithoutSpec 1
code="$(api POST /environments/local/apis "{\"name\":\"restless-backend\",\"baseUrl\":\"$backend_url\",\"specUrl\":\"$backend_url/docs/api.json\"}")" \
  || fail "add API request failed"
[ "$code" = 201 ] || fail "adding the backend's own API answered $code: $(cat "$work/body")"
expect_field status missing
expect_field instances.0.name manual
expect_number endpointCount
code="$(api POST /environments/local/apis "{\"name\":\"go-httpbin\",\"baseUrl\":\"http://httpbin.$namespace.svc.cluster.local\"}")" \
  || fail "add API request failed"
[ "$code" = 201 ] || fail "adding go-httpbin answered $code: $(cat "$work/body")"
expect_field status ok
expect_field scenarioCount 2
code="$(api GET /environments/local/apis)" || fail "list APIs request failed"
[ "$code" = 200 ] || fail "listing APIs answered $code"
expect_field 0.name go-httpbin
expect_field 0.lastRun.id "$id"
expect_field 1.name restless-backend
echo "ok   f a scan listed the run namespace's Services, and APIs added by spec URL and by base URL show their endpoints, scenarios and last run"

start_run "$(run_body "$(item httpbin load 20 30)" httpbin)"
expect_field pods 2
wait_state "$id" passed 240
expect_field exitCodes '[0,0]'
# Pod 1 can only pass the marker check with the data pod 0's setup handed over.
for pod in 0 1; do
  sql "select encode(gzip, 'base64') from restless.run_artifacts where run_id = '$id' and pod = $pod and kind = 'summary'" >"$work/summary.b64" \
    || fail "could not read the summary of pod $pod"
  marker="$(node -e '
    const s = JSON.parse(require("zlib").gunzipSync(Buffer.from(require("fs").readFileSync(process.argv[1], "utf8"), "base64")));
    const find = (o) => (o && typeof o === "object" ? (o.name === "setup data has the run marker" && "passes" in o ? o : Object.values(o).map(find).find(Boolean)) : undefined);
    const c = find(s);
    console.log(c ? `${c.passes}:${c.fails}` : "missing");' "$work/summary.b64")" || fail "could not decode the summary of pod $pod"
  case "$marker" in 0:* | *:[1-9]* | missing) fail "pod $pod marker check passes:fails is $marker" ;; esac
done
before_teardown="$(sql "select d.done_at < r.teardown_reported_at from restless.runs r join restless.run_pod_load_done d on d.run_id = r.id and d.pod = 1 where r.id = '$id'")" \
  || fail "could not read the load done and teardown times"
[ "$before_teardown" = t ] || fail "pod 1's load done was not before the teardown report: \"$before_teardown\""
[ "$(sql "select count(*) from restless.run_setups where run_id = '$id'")" = 0 ] || fail "the setup data of the ended run is still stored"
results "$id"
expect_field cleanup.status ok
echo "ok   g a two-pod write run passed: both pods' marker checks passed on pod 0's setup data, pod 0 tore down after pod 1's load ended, cleanup ok, setup data deleted"

start_run "$(run_body "$(item httpbin load 20 30)" httpbin)"
expect_field pods 2
# The client stays connected to the end: k6 does not exit while a dashboard client is connected, so the run only ends if the relay closes its streams.
curl -sN --max-time 200 "$base/runs/$id/live" >"$work/live.sse" 2>"$work/live.err" &
live=$!
wait_state "$id" passed 240
wait "$live" || fail "the live stream was still open 200 s after the run: $(cat "$work/live.err")"
node -e '
  const lines = require("fs").readFileSync(process.argv[1], "utf8").split("\n");
  const events = lines.flatMap((l, i) => (l.startsWith("event: ") ? [{ name: l.slice(7), data: JSON.parse(lines[i + 1].slice(6)) }] : []));
  const windows = events.flatMap((e) => (e.name === "windows" ? e.data : e.name === "window" ? [e.data] : []));
  if (!events.some((e) => e.name === "end")) { console.log("no end event"); process.exit(1); }
  if (!windows.some((w) => w.item === null && w.pods === 2 && w.requests > 0)) { console.log("no whole-run window with requests from both pods: " + JSON.stringify(windows.slice(-3))); process.exit(1); }
' "$work/live.sse" || fail "the live stream of the two-pod run is wrong: $(head -c 600 "$work/live.sse")"
echo "ok   h a client connected to /live saw windows with requests from both pods and the end event, and the run still ended"

# A ramp over 120 s that breaks a 1 ms p95 goal at once: the merged live numbers stop it after a few windows.
start_run "$(run_body '{"scenario":"httpbin","profile":"breakpoint","rate":20,"durationSec":120,"goals":{"p95Ms":0.001}}' httpbin)"
expect_field pods 2
wait_state "$id" failed 100
expect_field verdict failed
[ "$(field breakpointStoppedAt)" != null ] || fail "breakpointStoppedAt is not set"
case "$(field reason)" in "breakpoint: "*) ;; *) fail "the reason does not name the breakpoint: $(field reason)" ;; esac
results "$id"
expect_number results.0.breakpointRate
echo "ok   h a two-pod breakpoint run was stopped by the backend before its 120 s, failed, with its breakpoint rate"

# wait_metrics RUN STATUS SECONDS: the copy runs serviceMetricsDelaySec (kind values) after the run ends.
wait_metrics() {
  i=0
  while :; do
    results "$1"
    got="$(field serviceMetrics.0.status)" || fail "bad results for run $1: $(cat "$work/body")"
    [ "$got" = "$2" ] && return
    i=$((i + 1)); [ "$i" -ge "$3" ] && fail "the service metrics of run $1 are $got after $3 s, expected $2: $(cut -c1-400 "$work/body")"
    sleep 1
  done
}

# The stub starts with its Prometheus API answering 503, so the first copy is unavailable; Retry then reads the recorded answers.
code="$(api POST /environments/metrics/scan)" || fail "scan request failed"
[ "$code" = 200 ] || fail "the metrics scan answered $code: $(cat "$work/body")"
expect_field errors '[]'
expect_field apis.0.instance "$stub_ns/metrics-stub"
expect_field apis.0.result new
start_run "{\"environment\":\"metrics\",\"items\":[$(item httpbin-get smoke 2 10)],\"targets\":{\"httpbin-get\":\"http://metrics-stub.$stub_ns.svc.cluster.local:8080\"},\"startedBy\":\"e2e-kind\"}"
wait_state "$id" passed 180
metrics_run="$id"
wait_metrics "$metrics_run" unavailable 60
expect_field serviceMetrics.0.message 'Prometheus refused the query: HTTP 503'
expect_field serviceMetrics.0.series '[]'
ks exec deploy/metrics-stub -- node -e "fetch('http://127.0.0.1:8080/__mode', { method: 'POST', body: 'up' }).then((r) => r.text()).then(console.log)" \
  | grep -q '"down":false' || fail "could not switch the stub's Prometheus on"
code="$(api POST "/runs/$metrics_run/service-metrics/retry")" || fail "retry request failed"
[ "$code" = 200 ] || fail "the retry answered $code: $(cat "$work/body")"
expect_field 0.status ok
expect_field 0.target httpbin-get
expect_field 0.restarts 0
expect_field 0.series.length 5
expect_field 0.series.0.name cpu
[ "$(sql "select count(*) from restless.run_service_metrics where run_id = '$metrics_run'")" = 6 ] || fail "the run does not hold its six copied series"
results "$metrics_run"
expect_field serviceMetrics.0.status ok
code="$(api POST "/runs/$metrics_run/service-metrics/retry")" || fail "second retry request failed"
[ "$code" = 409 ] || fail "a retry with nothing unavailable answered $code, expected 409"
# The first run's environment has no Prometheus URL.
wait_metrics "$smoke_run" notConfigured 60
echo "ok   i a run's service metrics were copied after it ended: unavailable while Prometheus answered 503, ok with six series after Retry, notConfigured where the environment has no Prometheus"

# One stub plays both the zones API (the scenario's source) and the deliveries service; it lists a single zone, z1.
catalog_url="http://catalog-stub.$stub_ns.svc.cluster.local:8080"
sources_body() { echo "{\"environment\":\"local\",\"items\":[{\"scenario\":\"deliveries-api-writes\",\"profile\":\"smoke\",\"rate\":2,\"durationSec\":30$1}],\"targets\":{\"deliveries-api-writes\":\"$catalog_url\",\"zones-api\":\"$catalog_url\"},\"startedBy\":\"e2e-kind\"}"; }
catalog_query="$(printf %s "$catalog_url" | sed 's/:/%3A/g; s#/#%2F#g')"
code="$(api GET "/environments/local/scenarios/deliveries-api-writes/sources/zones?target=$catalog_query")" || fail "listing the source items failed"
[ "$code" = 200 ] || fail "listing the source items answered $code: $(cat "$work/body")"
expect_field 0.id z1
expect_field 0.label stub-zone
code="$(api POST /runs "$(sources_body ',"values":{"zone":["gone"]}')")" || fail "POST /runs with a gone zone failed"
[ "$code" = 400 ] || fail "a run on a zone the source does not list answered $code, expected 400: $(cat "$work/body")"
grep -q 'no longer lists gone' "$work/body" || fail "the refusal does not name the zone: $(cat "$work/body")"
start_run "$(sources_body ',"values":{"zone":["z1"]}')"
wait_state "$id" passed 180
results "$id"
expect_field samplers.0.discovery.sourceItems.zones.items 1
expect_field samplers.0.discovery.sourceItems.zones.dropped 0
echo "ok   j a run on a picked zone of the zones API passed: the source was listed, a zone it no longer lists was refused, and discovery counted the zone"
