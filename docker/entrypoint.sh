#!/bin/sh
set -u

dir="${RESTLESS_RESULTS_DIR:-/results}"
mkdir -p "$dir" 2>/dev/null || { echo "cannot create results dir $dir" >&2; exit 1; }
export K6_WEB_DASHBOARD=true
export K6_WEB_DASHBOARD_EXPORT="$dir/report.html"
# Millisecond sample times, so the backend can bucket and window the samples precisely.
export K6_CSV_TIME_FORMAT=unix_milli

pods="${RESTLESS_POD_COUNT:-}"
case "$pods" in
  *[!0-9]* | 0*)
    echo "RESTLESS_POD_COUNT must be a positive integer" >&2
    echo 1 > "$dir/exit_code"
    exit 1
    ;;
esac

scenarios="${RESTLESS_SCENARIOS_DIR:-/scenarios}"
if ls "$scenarios"/_registry.*.js >/dev/null 2>&1; then
  if ! sh /usr/local/lib/restless-compose-registry.sh "$scenarios"; then
    echo "cannot write $scenarios/_registry.js" >&2
    echo 1 > "$dir/exit_code"
    exit 1
  fi
fi

# The backend mounts the run's sources gzipped; k6 reads them from a plain file in the run's own volume.
if [ -f /restless/run/sources.json.gz ]; then
  if ! gunzip -c /restless/run/sources.json.gz > "$dir/sources.json"; then
    echo "cannot unpack /restless/run/sources.json.gz" >&2
    echo 1 > "$dir/exit_code"
    exit 1
  fi
  export RESTLESS_SOURCES_FILE="$dir/sources.json"
fi

cg="${RESTLESS_CGROUP_DIR:-/sys/fs/cgroup}"

cgroup_number() {
  value="$(cat "$1" 2>/dev/null)"
  case "$value" in
    '' | *[!0-9]*) ;;
    *) echo "$value" ;;
  esac
}

# cgroup v2 says "max" for no limit, which cgroup_number drops; v1 reports a huge number instead.
memory_limit() {
  limit="$(cgroup_number "$cg/memory.max")"
  [ -z "$limit" ] && limit="$(cgroup_number "$cg/memory/memory.limit_in_bytes")"
  [ "${#limit}" -lt 16 ] && echo "$limit"
}

limit="$(memory_limit)"
# Without a soft limit Go lets the heap grow to about twice the live data before collecting, past the pod's limit.
if [ -z "${GOMEMLIMIT:-}" ] && [ -n "$limit" ]; then
  export GOMEMLIMIT="$((limit / 10 * 8))"
fi

# Kernels before 5.19 have no memory.peak on cgroup v2, so the peak is sampled from memory.current.
sampler=
if [ ! -r "$cg/memory.peak" ] && [ ! -r "$cg/memory/memory.max_usage_in_bytes" ] && [ -r "$cg/memory.current" ]; then
  (
    peak=0
    while :; do
      current="$(cgroup_number "$cg/memory.current")"
      if [ -n "$current" ] && [ "$current" -gt "$peak" ]; then
        peak="$current"
        echo "$peak" > "$dir/memory_peak"
      fi
      sleep 2
    done
  ) &
  sampler=$!
fi

set -- run --include-system-env-vars --address "${RESTLESS_K6_ADDRESS:-0.0.0.0:6565}" --out "csv=$dir/samples.csv.gz"
if [ -n "${RESTLESS_SEGMENT:-}" ]; then
  : "${RESTLESS_SEGMENT_SEQUENCE:?RESTLESS_SEGMENT needs RESTLESS_SEGMENT_SEQUENCE}"
  set -- "$@" --execution-segment "$RESTLESS_SEGMENT" --execution-segment-sequence "$RESTLESS_SEGMENT_SEQUENCE"
elif [ "${pods:-1}" -gt 1 ]; then
  # An Indexed Job sets JOB_COMPLETION_INDEX in each pod.
  : "${JOB_COMPLETION_INDEX:?RESTLESS_POD_COUNT > 1 needs JOB_COMPLETION_INDEX}"
  . /usr/local/lib/restless-segment.sh
  segment="$(restless_segment "$pods" "$JOB_COMPLETION_INDEX")" || exit 1
  set -- "$@" --execution-segment "${segment% *}" --execution-segment-sequence "${segment#* }"
  export RESTLESS_GOALS=off
fi

# k6's console goes through a FIFO so the raw request lines never reach the disk.
max="${RESTLESS_REQUESTS_PART_BYTES:-}"
case "$max" in '' | *[!0-9]* | 0*) max=268435456 ;; esac
cap="${RESTLESS_REQUESTS_MAX_BYTES:-}"
case "$cap" in '' | *[!0-9]* | 0*) cap=0 ;; esac
fifo="$(mktemp -u "${TMPDIR:-/tmp}/restless-console.XXXXXX")"
mkfifo "$fifo" || exit 1
# Held open read-write until k6 exits, so an open never blocks if the other side never starts.
exec 3<>"$fifo"
# The group shares one stdin: if awk exits early, cat keeps draining so k6 never blocks on a full FIFO.
{ LC_ALL=C awk -v dir="$dir" -v max="$max" -v cap="$cap" '
function endpart() {
  if (cmd == "") return
  close(cmd); print n > (base ".lines"); close(base ".lines"); cmd = ""
}
/^RESTLESS_REQ / {
  line = substr($0, length("RESTLESS_REQ ") + 1); size = length(line) + 1
  if (full || (cap > 0 && total + size > cap)) { full = 1; skipped++; next }
  total += size
  if (cmd != "" && bytes + size > max) endpart()
  if (cmd == "") { base = sprintf("%s/requests-%04d", dir, part++); cmd = "gzip -c > " base ".ndjson.gz"; bytes = 0; n = 0 }
  print line | cmd; bytes += size; n++
  next
}
{ print > "/dev/stderr" }
END { endpart(); if (skipped > 0) print skipped > (dir "/requests-skipped") }
'; cat > /dev/null; } < "$fifo" 3>&- &
awkpid=$!

# Raw keeps the console file to the bare message, not a time/level/escaped copy.
k6 "$@" --log-format raw --console-output "$fifo" "$scenarios/_lib/main.js" 3>&- &
pid=$!
trap 'kill -TERM "$pid" 2>/dev/null' TERM INT

wait "$pid"
code=$?
# A trapped signal makes wait return early while k6 is still running teardown and the summary.
while kill -0 "$pid" 2>/dev/null; do
  wait "$pid"
  code=$?
done

# With no writer left, awk reads the end of the FIFO and finishes its last part.
exec 3>&-
# A TERM during the wait would return early, before awk has flushed its last part.
while kill -0 "$awkpid" 2>/dev/null; do wait "$awkpid" 2>/dev/null; done
rm -f "$fifo"
# Part 0 always exists: the backend reads a missing one as a lost export.
if [ ! -e "$dir/requests-0000.ndjson.gz" ]; then
  : | gzip -c > "$dir/requests-0000.ndjson.gz"
  echo 0 > "$dir/requests-0000.lines"
fi

[ -n "$sampler" ] && kill "$sampler" 2>/dev/null

echo "$code" > "$dir/exit_code"

peak="$(cgroup_number "$cg/memory.peak")"
[ -z "$peak" ] && peak="$(cgroup_number "$cg/memory/memory.max_usage_in_bytes")"
[ -z "$peak" ] && peak="$(cgroup_number "$dir/memory_peak")"
[ -n "$peak" ] && export RESTLESS_MEMORY_PEAK_BYTES="$peak"
[ -n "$limit" ] && export RESTLESS_MEMORY_LIMIT_BYTES="$limit"

if [ -n "${RESTLESS_BACKEND_URL:-}" ]; then
  [ -s "$dir/summary.json" ] && gzip -c "$dir/summary.json" > "$dir/summary.json.gz"
  [ -s "$dir/report.html" ] && gzip -c "$dir/report.html" > "$dir/report.html.gz"
  # The backend merges only these metrics, 2 of the 14 rows k6 writes per request. The metric name is the first
  # column and never quoted, so a line match is exact.
  [ -s "$dir/samples.csv.gz" ] \
    && zcat "$dir/samples.csv.gz" | grep -E '^(metric_name|http_req_duration|checks|dropped_iterations),' | gzip -c > "$dir/samples.min.csv.gz"
  # The dashboard variables would make these k6 runs export over the report.
  unset K6_WEB_DASHBOARD K6_WEB_DASHBOARD_EXPORT
  export RESTLESS_EXIT_CODE="$code"
  upload_start="$(date +%s)"
  upload_deadline="${RESTLESS_UPLOAD_DEADLINE_SEC:-600}"
  upload() {
    # Every run gets what is left of the one deadline.
    left=$((upload_deadline - ($(date +%s) - upload_start)))
    [ "$left" -lt 0 ] && left=0
    RESTLESS_UPLOAD_DEADLINE_SEC="$left" k6 run --quiet --no-usage-report --include-system-env-vars /usr/local/lib/restless-upload.js
  }
  upload_failed() { echo "could not upload the results; the backend will count them as missing" >&2; }
  RESTLESS_UPLOAD_STEP=files upload || upload_failed
  refused=
  number=0
  while [ -e "$dir/$(printf 'requests-%04d' "$number").ndjson.gz" ]; do
    base="$dir/$(printf 'requests-%04d' "$number")"
    truncated=
    [ -e "$dir/$(printf 'requests-%04d' "$((number + 1))").ndjson.gz" ] || truncated="$(cat "$dir/requests-skipped" 2>/dev/null)"
    if [ -n "$refused" ]; then :
    elif [ "$(( upload_deadline - ($(date +%s) - upload_start) ))" -le 0 ]; then echo "request part $number skipped: the upload deadline passed" >&2
    else
      RESTLESS_UPLOAD_PART="$base.ndjson.gz" RESTLESS_UPLOAD_PART_NUMBER="$number" RESTLESS_UPLOAD_PART_LINES="$(cat "$base.lines" 2>/dev/null)" RESTLESS_UPLOAD_PART_TRUNCATED="$truncated" upload || upload_failed
      if [ -e "$dir/part-refused" ]; then refused=1; echo "the backend refused request part $number (413); skipping the remaining parts" >&2; fi
    fi
    rm -f "$base.ndjson.gz" "$base.lines"
    number=$((number + 1))
  done
  rm -f "$dir/requests-skipped"
  RESTLESS_UPLOAD_STEP=complete upload || upload_failed
fi
exit "$code"
