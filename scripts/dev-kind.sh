#!/bin/sh
# Usage: sh scripts/dev-kind.sh [--repo <scenario repo>]...
# --repo builds each repo's image and stacks it locally; it needs node on the host. Exit codes: 0 ok, 2 usage.
# The kubeconfig it writes holds only the rights docs/backend.md lists for the backend, so the e2e proves that list.
set -eu
cd "$(dirname "$0")/.."
. scripts/lib/scenario-image.sh

# Prints a field of a repo's marker without the CR of a CRLF file or the quotes around the value.
marker_field() {
  tr -d '\r' < "$2/restless-scenarios.yaml" | sed -n "s/^$1:[[:space:]]*//p" | head -n1 \
    | sed 's/[[:space:]]*$//; s/^["'"'"']//; s/["'"'"']$//'
}

check_repo() {
  [ -f "$1/restless-scenarios.yaml" ] && [ -d "$1/scenarios" ] \
    || { echo "--repo needs a scenario repo (restless-scenarios.yaml and scenarios/): $1" >&2; exit 2; }
  command -v node >/dev/null || { echo "--repo needs node on the host to build the repo's registry" >&2; exit 2; }
  if [ -n "$(find "$1/scenarios" "$1/tests" -type l 2>/dev/null)" ]; then
    echo "$1: scenarios/ and tests/ must not hold symbolic links" >&2
    exit 2
  fi
  case "$(marker_field name "$1")" in '' | *[!a-z0-9-]*) echo "$1/restless-scenarios.yaml needs a lowercase name" >&2; exit 2 ;; esac
  [ -n "$(marker_field gitUrl "$1")" ] || { echo "$1/restless-scenarios.yaml needs a gitUrl" >&2; exit 2; }
}

repos=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo)
      [ "$#" -ge 2 ] || { echo "--repo needs a path" >&2; exit 2; }
      check_repo "$2"
      repos="$repos$(cd "$2" && pwd)
"
      shift 2 ;;
    *) echo "usage: sh scripts/dev-kind.sh [--repo <scenario repo>]..." >&2; exit 2 ;;
  esac
done

KIND_VERSION=v0.33.0
KIND_SHA256=aee6151561422756b764a4ae28e7f44cda5af5a9eead3cc9985112b1de8d8e0d
KUBECTL_VERSION=v1.37.0
KUBECTL_SHA256=6129359f4e1f3848a5572ccb0b26cf28b8ca08cef38c95a765b2f64a2c961a2f
NODE_IMAGE=kindest/node:v1.37.0@sha256:a1ed56cfb0e7b93589bdf97c8cd566405a265939e3620fc4f5de89adff580ae5
HTTPBIN_IMAGE=mccutchen/go-httpbin:2.26.0

cluster="${RESTLESS_KIND_CLUSTER:-restless}"
namespace="${RESTLESS_NAMESPACE:-restless-runs}"
image="${RESTLESS_IMAGE:-restless-runner:dev}"
dir="$PWD/.kind"
bin="$dir/bin"

fetch() {
  name="$1"; url="$2"; sum="$3"
  if [ -x "$bin/$name" ] && echo "$sum  $bin/$name" | sha256sum -c --status; then return; fi
  mkdir -p "$bin"
  curl -fsSL -o "$bin/$name.part" "$url"
  echo "$sum  $bin/$name.part" | sha256sum -c --quiet || { rm -f "$bin/$name.part"; exit 1; }
  chmod +x "$bin/$name.part"
  mv "$bin/$name.part" "$bin/$name"
}

[ "$(uname -sm)" = "Linux x86_64" ] || { echo "dev-kind.sh downloads Linux x86_64 binaries only" >&2; exit 1; }
fetch kind "https://github.com/kubernetes-sigs/kind/releases/download/$KIND_VERSION/kind-linux-amd64" "$KIND_SHA256"
fetch kubectl "https://dl.k8s.io/release/$KUBECTL_VERSION/bin/linux/amd64/kubectl" "$KUBECTL_SHA256"
export PATH="$bin:$PATH"
# kind would otherwise add its context to the user's own kube config and make it the current one.
export KUBECONFIG="$dir/admin.kubeconfig"

if ! kind get clusters | grep -qx "$cluster"; then
  set -- --name "$cluster" --image "$NODE_IMAGE" --wait 120s
  # The kubelet refuses a cgroup v1 host by default. Drop this once Kubernetes removes v1 support: such hosts then need v2.
  if [ "$(docker info --format '{{.CgroupVersion}}')" = 1 ]; then
    printf '%s\n' 'kind: Cluster' 'apiVersion: kind.x-k8s.io/v1alpha4' 'kubeadmConfigPatches:' '  - |' \
      '    kind: KubeletConfiguration' '    failCgroupV1: false' > "$dir/cgroup-v1.yaml"
    set -- "$@" --config "$dir/cgroup-v1.yaml"
  fi
  kind create cluster "$@"
else
  kind export kubeconfig --name "$cluster" >/dev/null
fi
k() { kubectl --context "kind-$cluster" "$@"; }

# A single-platform image without attestations: kind imports every manifest in the archive, and Docker 29 otherwise
# leaves an index whose children are missing from the local store.
docker build --provenance=false --sbom=false -t "$image" .
# The archive goes under .kind/tmp because snap-confined Docker cannot write under /tmp.
mkdir -p "$dir/tmp"
archive="$dir/tmp/restless-runner.tar"
if ! { docker save --platform linux/amd64 -o "$archive" "$image" && kind load image-archive --name "$cluster" "$archive"; }; then
  rm -f "$archive"
  docker info --format '{{.Driver}} {{.DriverStatus}}' || true
  docker image inspect --format '{{.Id}} {{.Architecture}}' "$image" || true
  docker image ls --tree "$image" || true
  echo "failed to load $image into kind" >&2
  exit 1
fi
rm -f "$archive"

stack="$dir/stack"
work="$dir/tmp/repo-work"
trap 'rm -rf "$work" "$archive"' EXIT
repo_images=
if [ -n "$repos" ]; then
  rm -rf "$stack" "$work"
  mkdir -p "$stack" "$work"
  # The loader runs as the caller so the backend can read the files it stacks.
  load_in_container() {
    docker run --rm --user "$(id -u):$(id -g)" --entrypoint /usr/local/bin/restless-load-scenarios -v "$stack:/work" "$@"
  }
  load_in_container "$image" --runtime /work
  runner_image="$image"
  while IFS= read -r repo_dir; do
    [ -n "$repo_dir" ] || continue
    repo_name="$(marker_field name "$repo_dir")"
    repo_url="$(marker_field gitUrl "$repo_dir")"
    # The repo's own runner version is kept, so the backend's compatibility refusal shows up locally.
    repo_runner="$(marker_field runner "$repo_dir")"
    ctx="$work/$repo_name"
    mkdir -p "$ctx"
    cp -RP "$repo_dir/scenarios" "$ctx/scenarios"
    repo_image="restless-repo-$repo_name:dev"
    build_scenario_image "$ctx" "$repo_name" "$repo_url" "$repo_image" "$repo_runner"
    docker save --platform linux/amd64 -o "$archive" "$repo_image" \
      && kind load image-archive --name "$cluster" "$archive" || { rm -f "$archive"; echo "failed to load $repo_image into kind" >&2; exit 1; }
    rm -f "$archive"
    load_in_container "$repo_image" /work
    repo_images="$repo_images${repo_images:+, }$repo_image"
  done <<REPOS
$repos
REPOS
fi

k create namespace "$namespace" --dry-run=client -o yaml | k apply -f -
k -n "$namespace" create secret generic target-auth --from-literal=token=kind-dev-token --dry-run=client -o yaml | k apply -f -
k -n "$namespace" apply -f - <<EOF
apiVersion: apps/v1
kind: Deployment
metadata:
  name: httpbin
spec:
  selector:
    matchLabels: { app: httpbin }
  template:
    metadata:
      labels: { app: httpbin }
    spec:
      containers:
        - name: httpbin
          image: $HTTPBIN_IMAGE
          imagePullPolicy: IfNotPresent
          ports: [{ containerPort: 8080 }]
          readinessProbe:
            httpGet: { path: /status/200, port: 8080 }
---
apiVersion: v1
kind: Service
metadata:
  name: httpbin
spec:
  selector: { app: httpbin }
  ports: [{ port: 80, targetPort: 8080 }]
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: restless-backend
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: restless-backend
rules:
  - apiGroups: [batch]
    resources: [jobs]
    verbs: [create, list, delete, patch]
  - apiGroups: ['']
    resources: [pods]
    verbs: [list]
  # Discovery lists the Services of each scanned namespace; scripts/e2e-kind.sh scans this one.
  - apiGroups: ['']
    resources: [services]
    verbs: [list]
  # Only create: the backend never reads Secrets, so it cannot read the target-auth token.
  - apiGroups: ['']
    resources: [secrets]
    verbs: [create]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: restless-backend
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: Role, name: restless-backend }
subjects: [{ kind: ServiceAccount, name: restless-backend }]
EOF
k -n "$namespace" rollout status deployment/httpbin --timeout=120s

gateway="$(docker network inspect kind -f '{{range .IPAM.Config}}{{.Gateway}} {{end}}' | tr ' ' '\n' | grep -m1 '\.')"
server="$(k config view --minify -o jsonpath='{.clusters[0].cluster.server}')"
k config view --minify --raw -o jsonpath='{.clusters[0].cluster.certificate-authority-data}' | base64 -d > "$dir/ca.crt"
token="$(k -n "$namespace" create token restless-backend --duration=24h)"
rm -f "$dir/kubeconfig"
kc() { kubectl --kubeconfig "$dir/kubeconfig" "$@"; }
kc config set-cluster kind --server="$server" --certificate-authority="$dir/ca.crt" --embed-certs >/dev/null
kc config set-credentials restless-backend --token="$token" >/dev/null
kc config set-context restless --cluster=kind --user=restless-backend --namespace="$namespace" >/dev/null
kc config use-context restless >/dev/null
rm -f "$dir/ca.crt"

cat <<EOF

kind cluster "$cluster" is ready: namespace $namespace, image $image, go-httpbin at http://httpbin.$namespace.svc.cluster.local
The backend runs outside the cluster with $dir/kubeconfig (valid 24 h; rerun this script for a new token).
Pods upload their results to the backend through the kind network's gateway: set results.backendUrl in the app
config to http://$gateway:<backend port> (the example config has http://172.18.0.1:8080, the usual address).

Start Postgres and the backend:
  docker run -d --name restless-dev-postgres -p 5432:5432 -e POSTGRES_USER=restless -e POSTGRES_PASSWORD=restless -e POSTGRES_DB=restless postgres:17.10-alpine
  cd app/backend
  DATABASE_URL='postgresql://restless:restless@localhost:5432/restless?schema=restless' npm run migration:deploy
  KUBECONFIG=$dir/kubeconfig RESTLESS_APP_CONFIG=\$PWD/config/app.example.yaml RESTLESS_DB_PASSWORD=restless npm run start:dev

kubectl as cluster admin: KUBECONFIG=$KUBECONFIG $bin/kubectl --context kind-$cluster ...
Delete the cluster with: KUBECONFIG=$KUBECONFIG $bin/kind delete cluster --name $cluster
EOF

if [ -n "$repos" ]; then
  cat <<EOF

Scenario repos are stacked in $stack. Put these in the app config:
  scenariosDir: $stack
  kubernetes.scenarioImages: [$repo_images]
EOF
fi
