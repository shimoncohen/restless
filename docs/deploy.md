# Deploy with Helm

How to install the backend and its UI into a cluster with the chart in `helm/`: what to prepare, which values to set,
and what an upgrade does. Releases and image names are in [CONTRIBUTING.md](../CONTRIBUTING.md#releases).

## Contents

- [Deploy with Helm](#deploy-with-helm)
  - [Before you install](#before-you-install)
  - [Values per environment](#values-per-environment)
  - [Image tags and the pull policy](#image-tags-and-the-pull-policy)
  - [One replica](#one-replica)
  - [Upgrades and the database](#upgrades-and-the-database)
  - [Scenario images](#scenario-images)

## Deploy with Helm

The chart in `helm/` installs the backend, which also serves the UI, as one Deployment with its
Service, a ConfigMap holding the platform config, a ServiceAccount and its Roles, and a Route
(`cloudProvider.flavor: openshift`) or, for any other flavor, an Ingress when `ingress.enabled` is
true. Before the backend starts, two init containers run in its pod:

- `scenarios` copies `/scenarios` from the runner image (`appConfig.kubernetes.image`, the image
  the runs use) into a volume the backend reads, so the backend applies the same rules as the pods.
  With `appConfig.kubernetes.scenarioImages` set, it copies only the runtime (`_lib`, `_profiles`,
  `_schema` and `version.txt`), and one more init container per listed image, `scenarios-<n>`, adds that image's scenarios;
- `migrate` applies the database migrations.

### Before you install

The chart creates none of these. Check each one; where a command is given, it must succeed:

- helm: `helm version` (https://helm.sh/docs/intro/install/).
- The app image and the runner image in a registry the cluster pulls from. A [release](../CONTRIBUTING.md#releases)
  pushes both to GitHub's container registry (GHCR); to build them yourself, use `app/Dockerfile` and `Dockerfile`,
  both from the repo root.
- The run namespace (`appConfig.kubernetes.namespace`): `oc get ns <run namespace>`.
- For images in a private registry, each pull Secret listed in `appConfig.kubernetes.imagePullSecrets`, in the run
  namespace: `oc -n <run namespace> get secret <name>`.
- The database password Secret in the release namespace, with the key `db.secretKey` (default
  `password`): `oc -n <release namespace> get secret <db.secretName>`.
- Each environment's target auth Secret (`authSecret`) in the run namespace:
  `oc -n <run namespace> get secret <authSecret.name>`. The backend also mounts it from the release
  namespace, to send the token to the sources that declare `auth`; the mount is optional, so
  without that Secret the backend still starts and only such sources fail:
  `oc -n <release namespace> get secret <authSecret.name>`.
- Rights to create Roles and RoleBindings in the run namespace and in every namespace listed in any
  environment's `scanNamespaces`: `oc auth can-i create roles -n <namespace>` and
  `oc auth can-i create rolebindings -n <namespace>`.
- The database itself: the schema and user from the database's owner, reachable from the release
  namespace.

### Values per environment

`helm/values.yaml` holds the defaults but cannot render alone: `db.secretName` is empty, and the
chart stops with a message until it names the Secret. Each environment needs its own values file;
`helm/ci/openshift-values.yaml` and `helm/ci/kubernetes-values.yaml` are examples. Set:

- `cloudProvider.flavor`, `cloudProvider.dockerRegistryUrl` and, when the registry needs one,
  `cloudProvider.imagePullSecretName` (a `global.cloudProvider` value wins over each),
- `image.tag` (empty means `v` plus the chart's `appVersion`),
- `podLabels` and `podAnnotations`, for any labels and annotations your cluster expects on the
  backend pod. They go on the pod only, never on the Deployment's selector,
- `metrics.scrape` (default `true`): adds the `prometheus.io/scrape`, `port` and `path` annotations
  to the pod, so a Prometheus that discovers pods by annotation scrapes the backend's `/metrics`,
- `route.host`, or `ingress.enabled` and `ingress.host`. The platform has no login yet, so anyone
  who reaches the Route can start runs: until it has one, set `route.enabled: false` and open the UI
  with `oc -n <release namespace> port-forward svc/<release> 8080:8080`,
- `db.secretName`, and `db.secretKey` when the key is not `password`,
- `appConfig`: the platform config, with the same keys as `app/backend/config/app.example.yaml`. Set
  `db`, `kubernetes.namespace`, `kubernetes.image` (the runner image with its registry and tag)
  and `environments` (allowed hosts, rate cap, auth Secret, namespaces to scan, and the Prometheus URL for
  [service metrics](backend.md#service-metrics)). The chart sets
  `scenariosDir` itself and, when `results.backendUrl` is empty, points it at the release's Service.
  The backend validates this file at startup, so a wrong key stops the pod with a message in its log.

Install, and later upgrade, with:

```bash
helm upgrade --install restless helm -n <release namespace> -f <environment values file> --wait
```

### Image tags and the pull policy

The chart's `image.tag` defaults to its own version, but the runner image moves on its own: set
`appConfig.kubernetes.image` to the scenarios version to run, with its tag.
Run pods pull that image every time (`Always`), so a tag you rebuild, such as `:master`, never runs an
older build a node has cached. An image pinned by digest (`@sha256:...`) is pulled only when missing.
Set `appConfig.kubernetes.imagePullPolicy` to override this, as the kind setup does for its locally
loaded image.

### One replica

The Deployment always has one replica and the `Recreate` strategy, and there is no `replicaCount`
value. Scans and the run watcher are not guarded against a second copy of the backend, and a rolling
update would run two copies during every upgrade. So an upgrade stops the old pod before the new one
starts, and the API and UI are down until the new pod is ready. Jobs already running stay in the
cluster meanwhile.

### Upgrades and the database

`migrate` applies new migrations forward only, before the new backend starts. Nothing rolls them
back: `helm rollback` to an older version starts the older backend against the newer schema.

The database is shared, and its owner controls its backups and maintenance; this chart takes no
backups. Agree the schema, user and backup coverage with them before the first deploy, and make sure
a backup exists before an upgrade that adds migrations (`app/backend/src/db/prisma/migrations`).

### Scenario images

Scenario repos reach a deployment as images listed in `appConfig.kubernetes.scenarioImages`. How they are built and
loaded is in [scenario-repos.md](scenario-repos.md#scenario-images).
When `scenarioImages` lists any image, `helm install` and `helm upgrade` first run a Helm hook Job, named after the
Deployment plus `-scenario-check`, before they change anything. It reads the `runner` field of each image's marker
and fails the release when its major or minor version differs from the runner version of `appConfig.kubernetes.image`
(the Deployment, and the old backend, are then left as they were). The failing container's log names the image. The
Job pulls with `cloudProvider.imagePullSecretName` in the release namespace, like the backend. It is deleted once it
passes; a failed Job stays, so its log can be read, until the next install or upgrade replaces it. With no scenario
images there is no Job.
After each deploy, start a short smoke run of every scenario: unit tests use made-up hosts, so a target or source
that needs a token, or that the cluster can't reach, only fails on the cluster.
