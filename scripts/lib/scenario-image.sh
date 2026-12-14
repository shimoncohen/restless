# Sourced by scripts/e2e-kind.sh and scripts/dev-kind.sh; run from the repo root.
# build_scenario_image <folder> <name> <git url> <tag> [runner]: builds <tag> from <folder>/scenarios on the runner image
# (runner_image, default restless-runner:dev), writing the registry and the marker into <folder> first. The marker names
# the runner version given, by default this repo's.
build_scenario_image() {
  _folder="$1"; _name="$2"; _url="$3"; _tag="$4"
  node scripts/build-registry.mjs --root "$_folder/scenarios" --out "$_folder/_registry.$_name.js" >/dev/null || return 1
  printf 'name: %s\ngitUrl: %s\nrunner: %s\n' "$_name" "$_url" "${5:-$(cat scenarios/version.txt)}" > "$_folder/restless-scenarios.yaml"
  docker build --provenance=false --sbom=false -f docker/scenario-repo.Dockerfile \
    --build-arg "RUNNER=${runner_image:-restless-runner:dev}" -t "$_tag" "$_folder"
}
