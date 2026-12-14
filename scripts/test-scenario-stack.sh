#!/bin/sh
set -u
id="$$"
runner="restless-runner-test:$id"
img_a="restless-scn-a-test:$id"
img_b="restless-scn-b-test:$id"
img_c="restless-scn-c-test:$id"
img_d="restless-scn-d-test:$id"
vol1="restless-stack-test-$id-1"
vol2="restless-stack-test-$id-2"
vol3="restless-stack-test-$id-3"
vol4="restless-stack-test-$id-4"
ctx="$(mktemp -d "$PWD/.stack-ctx.XXXXXX")"
trap 'rm -rf "$ctx"; docker rmi "$img_a" "$img_b" "$img_c" "$img_d" "$runner" >/dev/null 2>&1; docker volume rm "$vol1" "$vol2" "$vol3" "$vol4" >/dev/null 2>&1' EXIT INT TERM

# OpenShift runs pods as an arbitrary UID in group 0.
user=1000700000:0
run='{"runId":"stack","items":[{"scenario":"httpbin","profile":"load","rate":1,"durationSec":10},{"scenario":"httpbin-get","profile":"load","rate":1,"durationSec":10}],"overall":{"errorRate":0.01},"targets":{"httpbin":"http://x","httpbin-get":"http://x"},"safety":{"errorRate":0.2,"p99Ms":5000}}'

docker build -q -t "$runner" . >/dev/null || { echo "FAIL build runner"; exit 1; }

scenario_image() (
  umask 077
  mkdir -p "$1/scenarios"
  cp -r "scenarios/$3" "$1/scenarios/$3"
  node scripts/build-registry.mjs --root "$1/scenarios" --out "$1/_registry.$2.js" >/dev/null || return 1
  printf 'name: %s\ngitUrl: https://example.com/%s.git\nrunner: %s\n' "$2" "$2" "$(cat scenarios/version.txt)" \
    > "$1/restless-scenarios.yaml"
  docker build -q -f docker/scenario-repo.Dockerfile --build-arg "RUNNER=$runner" -t "$4" "$1" >/dev/null
)
scenario_image "$ctx/a" a httpbin "$img_a" && scenario_image "$ctx/b" b httpbin-get "$img_b" \
  && scenario_image "$ctx/c" c httpbin "$img_c" || { echo "FAIL build scenario images"; exit 1; }

# The template Dockerfile builds its registry at image build time, so it is tested through a real build.
templated_image() (
  node scripts/new-scenario-repo.mjs "$ctx/d" --name d --git-url https://example.com/d.git >/dev/null || return 1
  cp -r tests/fixtures/scenario-repo/scenarios/fixture-get "$ctx/d/scenarios/"
  docker build -q -f "$ctx/d/Dockerfile" --build-arg "RUNNER=$runner" -t "$img_d" "$ctx/d" >/dev/null || return 1
  uid="$(docker run --rm --entrypoint sh "$img_d" -c 'id -u; test ! -w /restless/repo/scenarios')" && [ "$uid" = 12345 ]
)
templated_image || { echo "FAIL build the image of a created scenario repo"; exit 1; }

new_volume() {
  docker volume create "$1" >/dev/null \
    && docker run --rm --user 0 --entrypoint sh -v "$1:/work" "$runner" -c 'chgrp 0 /work && chmod 2775 /work'
}
load() {
  vol="$1"; image="$2"; shift 2
  docker run --rm --user "$user" --entrypoint /usr/local/bin/restless-load-scenarios -v "$vol:/work" "$image" "$@" 2>&1
}
inspect() {
  docker run --rm --user "$user" --entrypoint sh -e "RESTLESS_RUN=$run" -v "$1:/work" "$runner" \
    -c 'sh /usr/local/lib/restless-compose-registry.sh /work && k6 inspect --execution-requirements --include-system-env-vars /work/_lib/main.js' 2>&1
}

failed=0
expect() {
  name="$1"; want="$2"; has="$3"; got="$4"; out="$5"
  if [ "$got" -eq "$want" ] && { [ "$has" = - ] || case "$out" in *"$has"*) true ;; *) false ;; esac; }; then
    echo "ok   $name"
  else
    echo "FAIL $name (exit $got)"; echo "$out" | cut -c1-200 | tail -n 8; failed=1
  fi
}

new_volume "$vol1" || { echo "FAIL create volume"; exit 1; }
out="$(load "$vol1" "$runner" --runtime /work)"; expect "the runner image loads the runtime" 0 - $? "$out"
out="$(docker run --rm --entrypoint ls -v "$vol1:/work" "$runner" /work)"
expect "the runtime folders landed" 0 "_lib
_profiles
_schema
version.txt" $? "$out"
docker run --rm --user "$user" --entrypoint sh -v "$vol1:/work" "$runner" -c 'touch /work/_lib/stale.js && chmod 444 /work/_lib/main.js'
out="$(load "$vol1" "$runner" --runtime /work)"; expect "the runtime loader reruns into a filled folder, as after an init container restart" 0 - $? "$out"
out="$(docker run --rm --entrypoint sh -v "$vol1:/work" "$runner" -c 'ls /work/_lib')"
case "$out" in *stale.js*) echo "FAIL the rerun kept a stale file"; failed=1 ;; *) echo "ok   the rerun replaces the runtime folders" ;; esac
out="$(load "$vol1" "$img_a" /work)"; expect "scenario image a loads" 0 - $? "$out"
out="$(docker run --rm --entrypoint cat -v "$vol1:/work" "$runner" /work/_repos/a.scenarios)"
expect "the loader lists the repo's scenarios" 0 "httpbin" $? "$out"
out="$(load "$vol1" "$img_b" /work)"; expect "scenario image b loads" 0 - $? "$out"
out="$(inspect "$vol1")"; expect "k6 inspect runs both images' scenarios from the merged registry" 0 - $? "$out"
out="$(docker run --rm --user "$user" --entrypoint sh -v "$vol1:/work" "$runner" -c 'cat /work/_repos/a.yaml /work/_repos/b.yaml')"
expect "each image's marker file is kept under _repos" 0 "name: b" $? "$out"
out="$(load "$vol1" "$img_a" /work)"; expect "the same image twice is refused" 1 "two scenario images are both named a" $? "$out"
listing() { docker run --rm --entrypoint sh -v "$1:/work" "$runner" -c 'cd /work && find . | sort'; }
before="$(listing "$vol1")"
out="$(load "$vol1" "$img_c" /work)"; expect "a scenario name already loaded is refused" 1 "scenario httpbin from c is already loaded" $? "$out"
[ "$before" = "$(listing "$vol1")" ] && echo "ok   a refused image leaves the folder unchanged" || { echo "FAIL a refused image changed the folder"; failed=1; }

new_volume "$vol4" || { echo "FAIL create volume"; exit 1; }
load "$vol4" "$runner" --runtime /work >/dev/null \
  && out="$(load "$vol4" "$img_d" /work)"; expect "the image of a created scenario repo loads" 0 - $? "$out"
out="$(docker run --rm --entrypoint cat -v "$vol4:/work" "$runner" /work/_repos/d.scenarios)"
expect "the created repo's image lists its scenario" 0 "fixture-get" $? "$out"

new_volume "$vol2" || { echo "FAIL create volume"; exit 1; }
load "$vol2" "$runner" --runtime /work >/dev/null && load "$vol2" "$img_a" /work >/dev/null \
  && docker run --rm --user "$user" --entrypoint sh -v "$vol2:/work" "$runner" -c 'cp /work/_registry.a.js /work/_registry.c.js'
out="$(inspect "$vol2")"; expect "two registries with the same scenario fail at merge" 107 "comes from two scenario images" $? "$out"

bad_repo() {
  vol="$1"; dir="$ctx/bad-$2"
  docker run --rm --user "$user" --entrypoint /usr/local/bin/restless-load-scenarios -v "$dir:/restless/repo:ro" -v "$vol:/work" "$runner" /work 2>&1
}
for c in none two badname noscenarios; do mkdir -p "$ctx/bad-$c/scenarios"; done
touch "$ctx/bad-two/_registry.x.js" "$ctx/bad-two/_registry.y.js" "$ctx/bad-badname/_registry.Bad_Name.js" "$ctx/bad-noscenarios/_registry.d.js"
chmod -R a+rX "$ctx"

new_volume "$vol3" || { echo "FAIL create volume"; exit 1; }
out="$(bad_repo "$vol3" none)"; expect "no registry file is refused" 1 "must hold exactly one _registry.<repo>.js" $? "$out"
out="$(bad_repo "$vol3" two)"; expect "two registry files are refused" 1 "must hold exactly one _registry.<repo>.js" $? "$out"
out="$(bad_repo "$vol3" badname)"; expect "an invalid repo name is refused" 1 'scenario repo name "Bad_Name" must be lowercase' $? "$out"
out="$(bad_repo "$vol3" noscenarios)"; expect "a repo with no scenarios is refused" 1 "d has no scenarios" $? "$out"
[ -z "$(docker run --rm --entrypoint ls -v "$vol3:/work" "$runner" -A /work)" ] && echo "ok   refused repos leave the folder empty" || { echo "FAIL a refused repo left files"; failed=1; }

docker run --rm --user "$user" --entrypoint sh -v "$vol3:/work" "$runner" -c 'mkdir -p /work/.stage-a/httpbin && echo junk > /work/.stage-a/httpbin/junk && echo junk > /work/.stage-a/_registry.a.js'
out="$(load "$vol3" "$img_a" /work)"; expect "a retry after a half-done attempt loads" 0 - $? "$out"
out="$(docker run --rm --entrypoint sh -v "$vol3:/work" "$runner" -c 'ls -A /work /work/httpbin; cat /work/_repos/a.yaml')"
case "$out" in *junk* | *.stage*) echo "FAIL the leftover stage reached the folder"; echo "$out"; failed=1 ;; *manifest.yaml*"name: a"*) echo "ok   the retry leaves no stage or junk behind" ;; *) echo "FAIL retry result"; echo "$out"; failed=1 ;; esac

out="$(docker run --rm --user "$user" --entrypoint sh "$runner" -c 'mkdir /tmp/w && cd /tmp/w && echo "export const registry = { constructor: 1 };" > _registry.k.js && echo "import { registry } from \"./_registry.js\"; export default function () { return registry; }" > t.js && sh /usr/local/lib/restless-compose-registry.sh /tmp/w && k6 inspect t.js' 2>&1)"
expect "a scenario named like an inherited property is not a clash" 0 - $? "$out"

exit "$failed"
