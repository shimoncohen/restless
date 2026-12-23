#!/bin/sh
# Usage: IMAGE=<scenario image> check-scenario-image.sh, inside that image, with the runs image's version.txt in /work.
# Exits 1 when the image's marker names another major or minor runner version than the runs image.
# Keep in step with the runner check in app/backend/src/scenarios/repos.ts.
set -eu

main() {
  want="$(cat "${VERSION_FILE:-/work/version.txt}")"
  got="$(sed -n "s/^runner:[[:space:]]*[\"']\{0,1\}\([0-9][0-9.]*\)[\"']\{0,1\}[[:space:]]*$/\1/p" \
    "${MARKER:-/restless/repo/restless-scenarios.yaml}" | head -n1)"
  if [ "${got%.*}" != "${want%.*}" ]; then
    echo "$IMAGE is built for runner ${got:-unknown}, but appConfig.kubernetes.image is runner $want:" \
      "rebuild it on that runner" >&2
    exit 1
  fi
  echo "$IMAGE: runner $got matches $want"
}

main "$@"
