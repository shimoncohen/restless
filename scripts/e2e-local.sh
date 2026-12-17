#!/bin/sh
set -u
log="$(mktemp)"
trap 'rm -f "$log"; docker compose down >/dev/null 2>&1' EXIT INT TERM

fail() {
  echo "FAIL $1"
  tail -n 20 "$log"
  exit 1
}

expect() {
  config="$1"; want="$2"; check="$3"
  rm -rf results
  sh scripts/run-local.sh "$config" >"$log" 2>&1
  got=$?
  [ "$got" -eq "$want" ] || fail "$config: exit $got, expected $want"
  for f in summary.json report.html samples.csv.gz exit_code; do
    [ -s "results/$f" ] || fail "$config: results/$f missing"
  done
  node -e "const m=JSON.parse(require('fs').readFileSync('results/summary.json')).metrics;$check" || fail "$config: summary.json check failed"
  # No backend runs here, so the pod leaves its first request part in results/ instead of uploading it.
  [ "$(gzip -dc results/requests-0000.ndjson.gz 2>/dev/null | wc -l)" -ge 1 ] || fail "$config: results/requests-0000.ndjson.gz has no request lines"
  echo "ok   $config: exit $got"
}

expect examples/httpbin-pass.json 0 'process.exit(m.http_reqs.values.count > 0 ? 0 : 1)'
expect examples/httpbin-flow.json 0 'const n=m.http_reqs.values.count;process.exit(n>=180&&n<=220&&m.iterations.values.count*2===n&&m.checks.values.rate===1?0:1)'
expect examples/httpbin-fail.json 99 'process.exit(m["http_reqs{scenario:item0}"].thresholds["rate>=1000"].ok === false ? 0 : 1)'

sh scripts/test-entrypoint.sh || exit 1
sh scripts/test-scenario-stack.sh || exit 1
