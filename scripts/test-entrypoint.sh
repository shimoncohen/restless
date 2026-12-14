#!/bin/sh
# Runs docker/entrypoint.sh inside the real image with a stub k6 that prints its arguments and RESTLESS_GOALS.
set -u
tag="restless-entrypoint-test:$$"
stubs="$(mktemp -d "$PWD/.entrypoint-stub.XXXXXX")"
trap 'rm -rf "$stubs"; docker rmi "$tag" >/dev/null 2>&1' EXIT INT TERM
cat > "$stubs/k6" <<'STUB'
#!/bin/sh
echo "ARGS: $*"
# STUB_CONSOLE is written to the --console-output file the way k6 writes its console.
prev=
for a in "$@"; do
  [ "$prev" = --console-output ] && [ -n "${STUB_CONSOLE:-}" ] && printf '%b' "$STUB_CONSOLE" > "$a"
  [ "$prev" = --console-output ] && [ -n "${STUB_BIG:-}" ] && head -c 300000 /dev/zero | tr '\0' x > "$a"
  prev="$a"
done
echo "GOALS: ${RESTLESS_GOALS-unset}"
echo "SOURCES: ${RESTLESS_SOURCES_FILE-unset} $([ -f "${RESTLESS_SOURCES_FILE:-/none}" ] && cat "$RESTLESS_SOURCES_FILE")"
echo "GOMEMLIMIT: ${GOMEMLIMIT-unset}"
[ -n "${RESTLESS_SCENARIOS_DIR:-}" ] && echo "REGISTRY: $(tr '\n' '|' < "$RESTLESS_SCENARIOS_DIR/_registry.js")"
echo "CSV TIME: ${K6_CSV_TIME_FORMAT-unset} DASHBOARD: ${K6_WEB_DASHBOARD-unset} EXIT: ${RESTLESS_EXIT_CODE-unset}"
# Only the upload run sees the memory numbers the entrypoint reads after the test.
case "$*" in
  *restless-upload.js*)
    case "${RESTLESS_MEMORY_PEAK_BYTES:-}" in '' | *[!0-9]*) peak="${RESTLESS_MEMORY_PEAK_BYTES-unset}" ;; *) peak=number ;; esac
    [ -n "${STUB_BUMP:-}" ] && peak="$RESTLESS_MEMORY_PEAK_BYTES"
    echo "MEM: peak=$peak limit=${RESTLESS_MEMORY_LIMIT_BYTES-unset}"
    ;;
  *)
    # STUB_BUMP stands in for a cgroup whose memory use rises and falls while k6 runs.
    if [ -n "${STUB_BUMP:-}" ]; then
      echo 222 > "$RESTLESS_CGROUP_DIR/memory.current"; sleep 3; echo 50 > "$RESTLESS_CGROUP_DIR/memory.current"
    fi
    ;;
esac
case "$*" in
  *restless-upload.js*)
    [ -n "${STUB_LEFT:-}" ] && [ "${RESTLESS_UPLOAD_STEP-}" = complete ] && echo "LEFT: $(ls "$RESTLESS_RESULTS_DIR" | grep requests- | tr '\n' ' ')"
    echo "UPLOAD: step=${RESTLESS_UPLOAD_STEP-none} part=${RESTLESS_UPLOAD_PART-none} number=${RESTLESS_UPLOAD_PART_NUMBER-none} lines=${RESTLESS_UPLOAD_PART_LINES-none} truncated=${RESTLESS_UPLOAD_PART_TRUNCATED:-none} deadline=${RESTLESS_UPLOAD_DEADLINE_SEC-unset}"
    if [ -n "${RESTLESS_UPLOAD_PART:-}" ]; then
      echo "PARTDATA: $(zcat "$RESTLESS_UPLOAD_PART" | tr '\n' '|')"
      [ -n "${STUB_REFUSE:-}" ] && [ "$RESTLESS_UPLOAD_PART_NUMBER" = "$STUB_REFUSE" ] && : > "$RESTLESS_RESULTS_DIR/part-refused"
    fi
    ;;
esac
# With STUB_WRITE the main run writes result files, like k6 does, and the upload run shows what the entrypoint made of them.
if [ -n "${STUB_WRITE:-}" ]; then
  case "$*" in
    *restless-upload.js*)
      echo "FILES: $(ls "$RESTLESS_RESULTS_DIR" | tr '\n' ' ')"
      echo "SAMPLES: $(zcat "$RESTLESS_RESULTS_DIR/samples.min.csv.gz" | tr '\n' '|')"
      echo "SUMMARY: $(zcat "$RESTLESS_RESULTS_DIR/summary.json.gz")"
      ;;
    *)
      printf '{"metrics":{}}' > "$RESTLESS_RESULTS_DIR/summary.json"
      printf 'metric_name,timestamp,metric_value\nhttp_req_duration,1,2\nhttp_reqs,1,1\nchecks,1,1\ndropped_iterations,1,1\n' | gzip -c > "$RESTLESS_RESULTS_DIR/samples.csv.gz"
      ;;
  esac
fi
case "$*" in *restless-upload.js*) ;; *) exit "${STUB_EXIT:-0}" ;; esac
STUB
# STUB_AWK_DIE makes awk exit at once, like a missing or crashing one.
cat > "$stubs/awk" <<'STUB'
#!/bin/sh
[ -n "${STUB_AWK_DIE:-}" ] && exit 1
exec /usr/bin/awk "$@"
STUB
mkdir "$stubs/run" "$stubs/badrun"
printf '{"s/x":{"items":[]}}' | gzip -c > "$stubs/run/sources.json.gz"
echo "not gzip" > "$stubs/badrun/sources.json.gz"
# A folder per case: the merged _registry.js a case writes must not satisfy the next one.
for d in stack-main stack-merge stack-ro; do
  mkdir "$stubs/$d"
  echo "export const registry = {};" | tee "$stubs/$d/_registry.a.js" > "$stubs/$d/_registry.b.js"
  chmod 777 "$stubs/$d"
done
mkdir "$stubs/cg"
echo 111 > "$stubs/cg/memory.current"
chmod 777 "$stubs/cg"; chmod 666 "$stubs/cg/memory.current"
chmod 755 "$stubs/awk" "$stubs" "$stubs/run" "$stubs/badrun" "$stubs/k6"; chmod 644 "$stubs/run/sources.json.gz" "$stubs/badrun/sources.json.gz"
docker build -q -t "$tag" . >/dev/null || { echo "FAIL build"; exit 1; }

failed=0
# usage: check <name> <expected exit> <expected substring or ->  <forbidden substring or -> [VAR=value ...]
check() {
  name="$1"; want="$2"; has="$3"; hasnt="$4"; shift 4
  out="$(docker run --rm --entrypoint sh -v "$stubs:/stub:ro" -e PATH="/stub:/usr/bin:/bin:/usr/local/bin" \
    -e RESTLESS_RESULTS_DIR=/tmp/r "$@" "$tag" /usr/local/bin/restless-entrypoint 2>&1)"
  got=$?
  ok=1
  [ "$got" -eq "$want" ] || ok=0
  [ "$has" = - ] || case "$out" in *"$has"*) ;; *) ok=0 ;; esac
  [ "$hasnt" = - ] || case "$out" in *"$hasnt"*) ok=0 ;; esac
  if [ "$ok" -eq 1 ]; then echo "ok   $name"; else echo "FAIL $name (exit $got)"; echo "$out" | cut -c1-200; failed=1; fi
}

check "pod count 3, index 1" 0 "--execution-segment 1/3:2/3 --execution-segment-sequence 0,1/3,2/3,1" - -e RESTLESS_POD_COUNT=3 -e JOB_COMPLETION_INDEX=1
check "pod count 3 forces goals off" 0 "GOALS: off" - -e RESTLESS_POD_COUNT=3 -e JOB_COMPLETION_INDEX=1
check "RESTLESS_SEGMENT wins over pod count" 0 "--execution-segment 0:1/2 --execution-segment-sequence 0,1/2,1" "1/3" \
  -e RESTLESS_SEGMENT=0:1/2 -e RESTLESS_SEGMENT_SEQUENCE=0,1/2,1 -e RESTLESS_POD_COUNT=3 -e JOB_COMPLETION_INDEX=1
check "RESTLESS_SEGMENT leaves goals alone" 0 "GOALS: unset" - -e RESTLESS_SEGMENT=0:1/2 -e RESTLESS_SEGMENT_SEQUENCE=0,1/2,1 -e RESTLESS_POD_COUNT=3
check "pod count abc" 1 "RESTLESS_POD_COUNT must be a positive integer" "ARGS" -e RESTLESS_POD_COUNT=abc
check "pod count 0" 1 "RESTLESS_POD_COUNT must be a positive integer" "ARGS" -e RESTLESS_POD_COUNT=0
check "pod count 1 has no segment flags" 0 "GOALS: unset" "--execution-segment" -e RESTLESS_POD_COUNT=1
check "no pod count has no segment flags" 0 "GOALS: unset" "--execution-segment"
check "csv samples have millisecond times" 0 "CSV TIME: unix_milli DASHBOARD: true" - -e RESTLESS_POD_COUNT=1
check "no backend URL uploads nothing" 0 - "restless-upload.js" -e RESTLESS_POD_COUNT=1
check "a backend URL runs the upload without the dashboard" 0 "ARGS: run --quiet --no-usage-report --include-system-env-vars /usr/local/lib/restless-upload.js" - \
  -e RESTLESS_POD_COUNT=1 -e RESTLESS_BACKEND_URL=http://backend -e RESTLESS_RUN_ID=r1
check "the upload reports k6's exit code" 0 "DASHBOARD: unset EXIT: 0" - -e RESTLESS_POD_COUNT=1 -e RESTLESS_BACKEND_URL=http://backend -e RESTLESS_RUN_ID=r1
check "the samples keep the header and the merged metrics and drop the rest" 0 \
  "SAMPLES: metric_name,timestamp,metric_value|http_req_duration,1,2|checks,1,1|dropped_iterations,1,1|" "http_reqs" \
  -e RESTLESS_POD_COUNT=1 -e RESTLESS_BACKEND_URL=http://backend -e RESTLESS_RUN_ID=r1 -e STUB_WRITE=1
check "the summary is gzipped and a missing report is skipped" 0 'SUMMARY: {"metrics":{}}' "report.html.gz" \
  -e RESTLESS_POD_COUNT=1 -e RESTLESS_BACKEND_URL=http://backend -e RESTLESS_RUN_ID=r1 -e STUB_WRITE=1

check "no mounted sources leaves RESTLESS_SOURCES_FILE unset" 0 "SOURCES: unset" - -e RESTLESS_POD_COUNT=1
check "mounted sources are unpacked into the results dir and named by RESTLESS_SOURCES_FILE" 0 'SOURCES: /tmp/r/sources.json {"s/x":{"items":[]}}' - \
  -e RESTLESS_POD_COUNT=1 -v "$stubs/run:/restless/run:ro"
check "sources that cannot be unpacked stop the pod before k6 starts" 1 "cannot unpack" "ARGS" -e RESTLESS_POD_COUNT=1 -v "$stubs/badrun:/restless/run:ro"
check "the unpacked sources sit in the results dir the upload run lists" 0 "samples.min.csv.gz sources.json summary.json" - \
  -e RESTLESS_POD_COUNT=1 -e RESTLESS_BACKEND_URL=http://backend -e RESTLESS_RUN_ID=r1 -e STUB_WRITE=1 -v "$stubs/run:/restless/run:ro"

check "a 512Mi memory limit sets GOMEMLIMIT to 80% of it" 0 "GOMEMLIMIT: 429496728" - -e RESTLESS_POD_COUNT=1 --memory 512m
check "a GOMEMLIMIT already set is kept" 0 "GOMEMLIMIT: 300MiB" - -e RESTLESS_POD_COUNT=1 --memory 512m -e GOMEMLIMIT=300MiB
check "no memory limit leaves GOMEMLIMIT unset" 0 "GOMEMLIMIT: unset" - -e RESTLESS_POD_COUNT=1

check "RESTLESS_SCENARIOS_DIR is where k6 loads main.js from" 0 "/stack/_lib/main.js" - -e RESTLESS_POD_COUNT=1 -e RESTLESS_SCENARIOS_DIR=/stack -v "$stubs/stack-main:/stack"
check "per-repo registries are merged into the stacked folder's _registry.js" 0 \
  "REGISTRY: import { registry as r0 } from './_registry.a.js';|import { registry as r1 } from './_registry.b.js';|" - \
  -e RESTLESS_POD_COUNT=1 -e RESTLESS_SCENARIOS_DIR=/stack -v "$stubs/stack-merge:/stack"
check "a stacked folder that can't be written stops the pod before k6 starts" 1 "cannot write /stack/_registry.js" "ARGS" \
  -e RESTLESS_POD_COUNT=1 -e RESTLESS_SCENARIOS_DIR=/stack -v "$stubs/stack-ro:/stack:ro"
check "no RESTLESS_SCENARIOS_DIR keeps /scenarios" 0 "/scenarios/_lib/main.js" "/stack" -e RESTLESS_POD_COUNT=1
check "an empty RESTLESS_SCENARIOS_DIR keeps /scenarios" 0 "/scenarios/_lib/main.js" "/stack" -e RESTLESS_POD_COUNT=1 -e RESTLESS_SCENARIOS_DIR=

upload_env="-e RESTLESS_POD_COUNT=1 -e RESTLESS_BACKEND_URL=http://backend -e RESTLESS_RUN_ID=r1"
# shellcheck disable=SC2086
check "the upload run gets the memory peak and the 512Mi limit in bytes" 0 "MEM: peak=number limit=536870912" - $upload_env --memory 512m
# shellcheck disable=SC2086
check "no memory limit leaves the limit unset but still reports a peak" 0 "MEM: peak=number limit=unset" - $upload_env
# shellcheck disable=SC2086
check "a failed k6 still passes the memory numbers to the upload run" 7 "MEM: peak=number limit=536870912" - $upload_env --memory 512m -e STUB_EXIT=7
# shellcheck disable=SC2086
check "without memory.peak the peak is the highest sample of memory.current" 0 "MEM: peak=222 limit=unset" - \
  $upload_env -e RESTLESS_CGROUP_DIR=/fakecg -e STUB_BUMP=1 -v "$stubs/cg:/fakecg"
check "no backend URL reads no memory numbers" 0 - "MEM:" -e RESTLESS_POD_COUNT=1 --memory 512m

backend="-e RESTLESS_POD_COUNT=1 -e RESTLESS_BACKEND_URL=http://backend -e RESTLESS_RUN_ID=r1"
console='noise one\nRESTLESS_REQ {"n":1}\nRESTLESS_REQ {"n":2}\nRESTLESS_REQ {"n":3}\nRESTLESS_REQ {"n":4}\nnoise two\n'
# Each marked line is 8 bytes with its newline, so 17 bytes hold two of them.
# shellcheck disable=SC2086
check "the main run writes its console to a FIFO in raw format" 0 "--log-format raw --console-output" - $backend
# shellcheck disable=SC2086
check "request lines are split into parts under the byte limit and never cut" 0 "PARTDATA: {\"n\":1}|{\"n\":2}|" - $backend -e STUB_CONSOLE="$console" -e RESTLESS_REQUESTS_PART_BYTES=17
# shellcheck disable=SC2086
check "the next part holds the remaining lines, numbered from 0 with their line counts" 0 "number=1 lines=2" - $backend -e STUB_CONSOLE="$console" -e RESTLESS_REQUESTS_PART_BYTES=17
# shellcheck disable=SC2086
check "the part data of the second part" 0 "PARTDATA: {\"n\":3}|{\"n\":4}|" - $backend -e STUB_CONSOLE="$console" -e RESTLESS_REQUESTS_PART_BYTES=17
# shellcheck disable=SC2086
check "lines that are not marked reach stderr unchanged and not the parts" 0 "noise two" "PARTDATA: noise" $backend -e STUB_CONSOLE="$console" -e RESTLESS_REQUESTS_PART_BYTES=17
# shellcheck disable=SC2086
check "an invalid part size falls back to one part" 0 "number=0 lines=4" "number=1" $backend -e STUB_CONSOLE="$console" -e RESTLESS_REQUESTS_PART_BYTES=abc
# shellcheck disable=SC2086
check "a pod with no requests still uploads an empty part 0 with 0 lines" 0 "step=none part=/tmp/r/requests-0000.ndjson.gz number=0 lines=0" - $backend
# shellcheck disable=SC2086
check "files, then parts, then complete" 0 "step=files part=none number=none lines=none truncated=none deadline=600" - $backend
out="$(docker run --rm --entrypoint sh -v "$stubs:/stub:ro" -e PATH="/stub:/usr/bin:/bin:/usr/local/bin" -e RESTLESS_RESULTS_DIR=/tmp/r $backend \
  -e STUB_CONSOLE="$console" -e RESTLESS_REQUESTS_PART_BYTES=17 "$tag" /usr/local/bin/restless-entrypoint 2>&1 | grep -E '^UPLOAD:' | cut -d' ' -f2 | tr '\n' ' ')"
if [ "$out" = "step=files step=none step=none step=complete " ]; then echo "ok   upload order: files, each part, complete last"; else echo "FAIL upload order: $out"; failed=1; fi
# shellcheck disable=SC2086
check "a refused part skips the remaining parts and says so once" 0 "the backend refused request part 0 (413); skipping the remaining parts" "number=1" $backend -e STUB_CONSOLE="$console" -e RESTLESS_REQUESTS_PART_BYTES=17 -e STUB_REFUSE=0
# shellcheck disable=SC2086
check "complete still runs after a refused part" 0 "step=complete" - $backend -e STUB_CONSOLE="$console" -e RESTLESS_REQUESTS_PART_BYTES=17 -e STUB_REFUSE=0
# shellcheck disable=SC2086
check "the part files are deleted once handled" 0 "LEFT: " "LEFT: requests" $backend -e STUB_CONSOLE="$console" -e RESTLESS_REQUESTS_PART_BYTES=17 -e STUB_LEFT=1
# shellcheck disable=SC2086
check "a failing k6 with request lines keeps its exit code" 7 "number=0 lines=4" - $backend -e STUB_CONSOLE="$console" -e STUB_EXIT=7
# shellcheck disable=SC2086
check "the deadline is shared: each run gets what is left" 0 "step=complete part=none number=none lines=none truncated=none deadline=" "deadline=601" $backend -e RESTLESS_UPLOAD_DEADLINE_SEC=100
# shellcheck disable=SC2086
check "the part limit counts bytes, not characters" 0 "number=1 lines=1" - $backend -e STUB_CONSOLE='RESTLESS_REQ {"n":"\303\251"}\nRESTLESS_REQ {"n":"\303\251"}\n' -e RESTLESS_REQUESTS_PART_BYTES=21
# shellcheck disable=SC2086
check "a dead awk does not hang k6 past a full FIFO or change the exit code, and part 0 still goes up empty" 7 "number=0 lines=0" - $backend -e STUB_AWK_DIE=1 -e STUB_BIG=1 -e STUB_EXIT=7
# Each marked line is 8 bytes with its newline: a cap of 20 holds two, and the other two are skipped.
# shellcheck disable=SC2086
check "past the cap, lines are counted and skipped, and only the last part carries the count" 0 "number=1 lines=1 truncated=2" "number=0 lines=1 truncated=2" $backend -e STUB_CONSOLE="$console" -e RESTLESS_REQUESTS_PART_BYTES=8 -e RESTLESS_REQUESTS_MAX_BYTES=20
# shellcheck disable=SC2086
check "the skipped lines are not in any part and not on stderr" 0 "PARTDATA: {\"n\":2}|" "{\"n\":3}" $backend -e STUB_CONSOLE="$console" -e RESTLESS_REQUESTS_PART_BYTES=8 -e RESTLESS_REQUESTS_MAX_BYTES=20
# shellcheck disable=SC2086
check "a cap hit before any line leaves an empty part 0 that carries the count" 0 "number=0 lines=0 truncated=4" - $backend -e STUB_CONSOLE="$console" -e RESTLESS_REQUESTS_MAX_BYTES=3
# shellcheck disable=SC2086
check "a run under the cap sends no truncated count" 0 "number=0 lines=4 truncated=none" "truncated=1" $backend -e STUB_CONSOLE="$console" -e RESTLESS_REQUESTS_MAX_BYTES=1000
# shellcheck disable=SC2086
check "an invalid cap means no cap" 0 "number=0 lines=4 truncated=none" - $backend -e STUB_CONSOLE="$console" -e RESTLESS_REQUESTS_MAX_BYTES=abc
# shellcheck disable=SC2086
check "the exit code survives a capped run" 7 "truncated=2" - $backend -e STUB_CONSOLE="$console" -e RESTLESS_REQUESTS_MAX_BYTES=20 -e STUB_EXIT=7

exit "$failed"
