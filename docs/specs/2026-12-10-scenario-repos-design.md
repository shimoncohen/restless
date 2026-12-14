# Scenario repos: design

## Contents

- [TLDR](#tldr)
- [1. Context and goals](#1-context-and-goals)
- [2. How a deployment gets its scenarios](#2-how-a-deployment-gets-its-scenarios)
  - [2.1 Images](#21-images)
  - [2.2 Stacking at pod start](#22-stacking-at-pod-start)
  - [2.3 Registry](#23-registry)
  - [2.4 Backend and chart](#24-backend-and-chart)
- [3. A scenario repo](#3-a-scenario-repo)
  - [3.1 Layout](#31-layout)
  - [3.2 Creating one](#32-creating-one)
  - [3.3 CI](#33-ci)
- [4. Skills](#4-skills)
- [5. Finding repos](#5-finding-repos)
- [6. Order of work](#6-order-of-work)
- [7. Open questions](#7-open-questions)
- [Appendix A: Alternatives considered](#appendix-a-alternatives-considered)
- [Appendix B: Prototype](#appendix-b-prototype)

## TLDR

Scenarios move out of this repo into scenario repos, so the platform carries no team-specific
scenarios and anyone can use it as is. Each scenario repo builds a small image on top of the
platform's runner image. A deployment lists the scenario images it wants, and every backend and k6
pod copies them into one folder when it starts. The skills stay in this repo: they ask which
scenario repo to write to, suggest the ones the deployment already runs, and can create a new one,
asking whether it should be public or private.

| Part | Decision | Needs | Gives | Main limit |
|---|---|---|---|---|
| Combining repos | The chart lists scenario images, and init containers stack them at pod start | One init container per image in the backend pod and each k6 Job pod | Adding or bumping a repo is a values change, with no bundle build | About 1 s of pod start per image (measured on a test cluster) |
| Images | `restless-runner` (k6, runtime, node, tools), and scenario images `FROM` it | A registry CI can push to: GitHub's registry (GHCR) with the built-in token | Each repo pins the runner version it was built for | The runner image grows by node |
| Tools and skills | They stay in this repo, and scenario-repo CI runs the tools inside `restless-runner` | A clone of this repo to write scenarios | One copy of the skills and rules | A second clone for people who work in a scenario repo |
| Finding repos | The deployment lists the repos it loaded, with a GitHub topic search as fallback | A marker file in each scenario image | A new user needs only the platform URL | Topic search finds only repos the user can see |

## 1. Context and goals

Today every scenario lives in `scenarios/` in this repo and ships in one image, `restless-scenarios`, which
also holds k6 and the runtime (`_lib`, profiles, schema). The backend copies the scenarios out of that
image in an init container, so it validates the same files the k6 pods run.

Goals:

- This repo holds the platform and two example scenarios (`httpbin`, `httpbin-get`), nothing else.
- Scenarios live in scenario repos, public or private, as many as their owners want.
- One deployment can run scenarios from several scenario repos.
- This repo has everything needed to create a scenario repo and keep it working.
- Someone who doesn't have a scenario repo locally can still find it, and running its scenarios
  needs no local copy at all.

## 2. How a deployment gets its scenarios

### 2.1 Images

- `restless-runner` replaces today's `restless-scenarios` image. It holds k6, the entrypoint, `_lib`,
  `_profiles`, `_schema`, node, and the tool scripts with their dependencies (registry, verify, the
  test setup with the k6 stubs). It is built on the official node Alpine image with the k6 binary
  copied in, and pushed as `ghcr.io/<owner>/<platform repo>-runner` (`restless-runner:dev` locally).
- `restless-examples` is built in this repo from `httpbin` and `httpbin-get`.
- Each scenario repo builds `<repo>:<version>` as `FROM restless-runner:<version>` plus a `COPY` of its
  scenarios, its generated registry file and its marker file. Building on the runner keeps the extra
  layer small and pins the runner version the scenarios were checked against.

### 2.2 Stacking at pod start

The chart value `scenarioImages` lists the images. The backend pod and every k6 Job pod get one init
container per image, all sharing an `emptyDir`:

1. The runner's own files (`_lib`, `_profiles`, `_schema`) are copied first.
2. Each scenario image's init container runs the runner's loader. It copies the image's scenario
   folders flat into the shared folder, next to `_lib`, and fails if a folder with that name is
   already there. It also copies the repo's registry file (`_registry.<repo>.js`) and marker file.
3. The main container uses the shared folder as its scenarios folder.

The folder stays flat because scenarios import `../_lib/…`. A folder per repo would break those
imports, and the backend's folder scan stays as it is.

### 2.3 Registry

k6 can't list a directory, so `_registry.js` imports every scenario by name, and today it embeds each
manifest as JSON. With several repos:

- Each scenario repo's CI generates its own `_registry.<repo>.js` with the registry script's new
  per-repo mode. The script parses the YAML manifests, as `npm run scenarios:registry` does today.
- The runner's entrypoint writes `_registry.js` before k6 starts. It imports each repo's registry and
  merges them, throwing on a scenario name that appears twice. This step only lists files, so
  nothing parses YAML at runtime.

### 2.4 Backend and chart

- The config gains `scenarioImages`, a list of images (a pull secret per image waits until a registry needs one). The Job builder adds the same init
  containers to each k6 Job, and the chart adds them to the backend deployment.
- At startup the backend reads each repo's marker file. It refuses to start on an invalid marker, or
  on a repo built for a runner whose major.minor version differs from the deployment's runner. The
  runner's version is `scenarios/version.txt`, which release-please keeps. A scenario name that
  appears twice never gets this far: the loader already refuses it.
- The catalog API gains a `repos` list (name, git URL, runner version, scenarios), and each scenario
  names its repo. The repo's own version is its image tag, so the list leaves it out. The UI shows
  the repo on the scenario list and in the catalog, linked to its git URL.
- With `scenarioImages` empty, the backend loads the scenarios inside the runner image as it does
  today, and their repo is empty. That keeps every step of the migration deployable.

## 3. A scenario repo

### 3.1 Layout

| Path | Holds |
|---|---|
| `restless-scenarios.yaml` | The marker file: repo name, git URL, and the runner version it is built for |
| `scenarios/<name>/` | `manifest.yaml`, `requests.js` and `spec.snapshot.json`, as today |
| `tests/` | The scenarios' sampler tests and fixtures |
| `Dockerfile` | `FROM restless-runner:<version>`, the scenarios, the registry file and the marker file |
| `.github/workflows/ci.yml` | Verify and test inside the runner, then build and push the image |
| `README.md` | How to write scenarios (from a clone of the platform repo with its skills), and the `scenarioImages` entry that deploys the image |

### 3.2 Creating one

This repo ships `scripts/skills/new-scenario-repo.mjs`, which writes the layout above into a local
folder, with the runner version set to the current one. The skill runs it when the user picks
"new repo", after asking the name and whether the repo should be public or private. The skill then
runs `gh repo create` only after the user's yes, adds the `restless-scenarios` topic, and pushes.

A test in this repo creates a scenario repo with the script, adds the example scenario, and runs
that repo's verify and tests, so the script can't drift from the tools.

### 3.3 CI

The scenario repo's CI runs the tools from `restless-runner`, at the version in the marker file. CI reads
that version from the marker, so it is written in one place:

- `verify`: the same checks as `npm run scenarios:verify`, including `k6 inspect` on each scenario.
- `test`: the repo's tests, with the k6 stubs and test setup from the runner image.
- The runner image and the registry to push to are repo settings (Actions variables), so a repo can
  move to another registry without editing the workflow. The defaults are the public runner on GHCR
  and the repo's own GHCR path, pushed with the built-in `GITHUB_TOKEN`.
- The image build, with the `org.opencontainers.image.source` label set to the repo URL, pushed to
  that registry.

## 4. Skills

`generate-scenarios` and `update-stale-scenarios` stay in this repo, and Claude runs from a clone of
it. Each starts by choosing the target repo:

1. `node scripts/skills/catalog.mjs repos` lists the repos the deployment runs, and which of them
   already holds scenarios for the API.
2. When one repo already has the API's scenarios, the skill suggests it. Otherwise it lists the
   deployed repos, then other repos with the `restless-scenarios` topic the user can see, then "new repo".
3. A repo that isn't on disk is looked for under `~/Documents`, and cloned there if it's missing.
4. The skill writes, verifies, tests and smoke-runs in that repo, and opens the PR there.

The tool scripts take `--repo <path>`, defaulting to this repo, so they work on either. With a repo,
verify and the tests run on a temporary folder that joins the runner's `_lib`, `_profiles` and
`_schema` with the repo's scenarios and tests, the same flat layout a deployment stacks. For smoke
runs, `scripts/dev-kind.sh --repo <path>` builds the repo's scenario image and stacks it in the local
cluster the way a deployment does. The rules
file (`.claude/skills/scenario-rules.md`) says where scenarios go and how to choose the repo.

Shipping the skills as a plugin, so they work from inside a scenario repo, is kept as an option for
later.

## 5. Finding repos

- **Running** an existing scenario needs nothing local: it runs from the deployed images, through the
  UI or the API.
- **Writing** needs the repo. The skill gets its URL from the deployment (`catalog.mjs repos`), and
  falls back to `gh search repos --topic restless-scenarios` for repos that aren't deployed.
- A new user needs only the platform URL and a clone of this repo.

## 6. Order of work

1. **Runtime** (this repo): the runner image, the loader, the merged registry at start, the per-repo
   registry mode, `scenarioImages` in the backend and the chart, and the examples image. An empty
   `scenarioImages` keeps today's behaviour.
2. **Discovery** (this repo): marker files, `repos` in the catalog API, the repo on scenarios in the
   UI, and `catalog.mjs repos`.
3. **Org-free CI and chart** (this repo): CI pushes the images and the chart to GHCR with the
   built-in token. The chart renders its own labels; a deployment adds its own labels and annotations
   through `podLabels` and `podAnnotations`, and a `metrics` switch keeps the Prometheus scrape
   annotations.
4. **Skills and new repos** (this repo): `new-scenario-repo.mjs` with its test, `--repo` on the
   tools, and the skills' repo choice.
5. **Scenario repos**: created with the script. Existing scenarios move in with their tests and
   fixtures, keeping their history (`git filter-repo`). Each repo's CI builds its image.
6. **Cleanup** (this repo): remove the moved scenarios and the old load path. A deployment's values
   list `restless-examples` and its scenario repos' images. Deploy, then smoke-run them.
7. **Publish**: once team scenarios have moved out, the tree is scanned for secrets and internal names
   and published as a public repo in one fresh commit, with an MIT license.

Run history is kept: scenario names don't change, and runs refer to scenarios by name.

## 7. Open questions

- A cluster that can't reach GHCR needs the images pushed to a registry it already pulls from.
- A private scenario repo's image on GHCR needs a pull secret in the cluster, and the discovery step left
  per-image pull secrets out. Until they exist, such a repo pushes its image to a registry the cluster
  already pulls from.

## Appendix A: Alternatives considered

- **One bundle image built from every repo:** each repo change needs a rebuild, and someone has to
  own the bundle build.
- **git-sync pulling repos at runtime:** needs a git token in the cluster, and runs don't use a
  pinned version.
- **Skills as a plugin, with the tools in the runner image:** works from inside a scenario repo, but
  needs Docker locally and a plugin to publish. Kept as an option for later.
- **Tools as an npm package, or a template repo copied around:** adds release upkeep, or copies that
  drift.
- **A list of known repos in this repo:** it is the noise the split removes, and it would put private
  repo names in a repo others use.
- **A folder per repo inside the shared folder:** breaks the `../_lib` imports (see Appendix B).

## Appendix B: Prototype

The riskiest part, stacking scenarios at pod start and writing the registry then, was tried before
writing this design.

- **Locally**, in `grafana/k6:2.3.0` as an OpenShift-style user with no network: two repos' scenarios
  were copied into one folder and the merged registry was written at start. `k6 inspect` on a run
  mixing `httpbin` (one repo) and a scenario from the other repo exited 0. A name clash was caught
  at copy time, and again by the merged registry.
- **On an OpenShift test cluster**, as a pod with three init containers and one runner using the deployed
  scenarios image, under OpenShift's assigned user and a shared `emptyDir`: `k6 inspect` exited 0.
  Each extra init container added about 1 s, and the first pull of the image on that node took 3.1 s.
- Not measured: the pull time of a real, small scenario image, and the backend and Job builder
  changes, which this design only describes.
