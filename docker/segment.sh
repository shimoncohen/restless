# Sourced by the entrypoint. restless_segment N I prints k6's execution segment and sequence for pod I of N,
# for example "1/3:2/3 0,1/3,2/3,1"; every pod gets the same sequence so k6 splits VUs and rate consistently.
restless_segment() {
  local n i v sequence k from to
  n="$1"
  i="$2"
  for v in "$n" "$i"; do
    case "$v" in '' | *[!0-9]*) echo "restless_segment: N and I must be integers, got '$n' '$i'" >&2; return 1 ;; esac
  done
  [ "$i" -lt "$n" ] || { echo "restless_segment: I ($i) must be below N ($n)" >&2; return 1; }
  sequence=0
  k=1
  while [ "$k" -lt "$n" ]; do
    sequence="$sequence,$k/$n"
    k=$((k + 1))
  done
  from="$i/$n"
  [ "$i" -eq 0 ] && from=0
  to="$((i + 1))/$n"
  [ "$((i + 1))" -eq "$n" ] && to=1
  echo "$from:$to $sequence,1"
}
