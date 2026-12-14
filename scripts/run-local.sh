#!/bin/sh
set -eu
config="${1:?usage: scripts/run-local.sh <run-config.json>}"
mkdir -p results
docker compose up -d echo
docker compose run --rm --no-deps --entrypoint sh k6 -c 'i=0; until wget -qO- http://echo:8080/status/200 >/dev/null 2>&1; do i=$((i+1)); [ "$i" -ge 30 ] && exit 1; sleep 1; done' \
  || { echo "echo did not become ready" >&2; exit 1; }
RESTLESS_RUN="$(cat "$config")" docker compose run --rm --build --service-ports --user "$(id -u):$(id -g)" k6
