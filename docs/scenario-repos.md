# Scenario repos and scenario images

Scenarios live in scenario repos outside the platform repo, and a deployment loads each one as an image. This page is the
reference for that: the image format, how the platform stacks the images, the tools a scenario repo's CI runs, and how
to try a repo on a local kind cluster. For a step-by-step start, see
[Your first scenario repo](../README.md#your-first-scenario-repo).

## Contents

- [Scenario images](#scenario-images)
- [Scenario repos](#scenario-repos)

### Scenario images

`appConfig.kubernetes.scenarioImages` is an optional list of images whose scenarios the platform runs.
At pod start, in both the run pods and the backend pod, an init container runs the runtime from
`kubernetes.image` and one loader per listed image into a shared folder, and the pod uses that folder as
its scenarios folder. A list that is empty or unset runs the scenarios inside `kubernetes.image`, as before.
The loader refuses an image whose scenario name, or repository name, is already loaded.
Run pods pull with the Secrets named in `kubernetes.imagePullSecrets`, which must exist in the run
namespace; with none listed, every image must come from a registry the namespace can already pull from.
The backend pod pulls with `cloudProvider.imagePullSecretName` in the release namespace.

Build a scenario image `FROM` the runner image with `docker/scenario-repo.Dockerfile`. Its build context
holds `restless-scenarios.yaml`, `_registry.<repo>.js` (from
`node scripts/build-registry.mjs --root <scenarios folder> --out <file>`) and a `scenarios/` folder.
The marker file `restless-scenarios.yaml` has three fields: `name` (the repo's name), `gitUrl` (where its
code lives, shown as a link in the UI) and `runner` (the runner version it was built for, such as `0.1.0`).
The loader keeps each repo's marker and scenario list in `_repos/` in the scenarios folder. Build the image with:

```bash
docker build -f docker/scenario-repo.Dockerfile --build-arg RUNNER=<runner image> -t <image> <context>
```

`scripts/e2e-kind.sh` builds one this way for its kind run.

The backend reads `_repos/` at start and refuses to start when a repo's `runner` has a different major
or minor version than `scenarios/version.txt`, the runner's own version (patch versions may differ).
That keeps a repo built for an older runner from running against a newer one. The chart checks the same rule before
an install or upgrade: a hook Job runs each listed image and fails the release while the old backend still serves, so
rebuild each scenario image on a new runner's minor version before deploying it. `GET /repos` lists the
loaded repos, and each scenario in `GET /scenarios` says which repo it comes from.

### Scenario repos

Scenarios live in scenario repos outside this one; this repo keeps the runner and the platform's examples. The
runner image (`restless-runner`, published as `ghcr.io/<owner>/<repo>-runner`) carries node and the tool scripts at
`/restless/tools` next to k6, so a scenario repo's CI needs nothing else. It runs these there:

- `node scripts/verify-scenarios.mjs --repo <repo>` checks a repo's scenarios, and
  `node scripts/test-repo.mjs --repo <repo>` runs its tests.
- `node scripts/skills/changed.mjs --repo <repo>` lists the scenarios a change affects.

`node scripts/new-scenario-repo.mjs <dir> --name <name> --git-url <url>` writes an empty scenario repo: the marker, a
Dockerfile, a CI workflow, a README and a `.gitignore`, pinned to the runner version in `scenarios/version.txt`.
The scenario skills pick the repo to write to, or offer to create one.

To try a repo on a local kind cluster, run `sh scripts/dev-kind.sh --repo <repo>` (repeat it for several repos). It
needs node on the host (`command -v node`) to build each repo's registry. It builds each repo's image on the local
runner image, loads it into kind, stacks the repos into `.kind/stack/` and prints the `scenariosDir` and
`scenarioImages` lines for the app config. The marker's `runner` value is kept, so a repo built for another runner
version is refused by the backend at start, as it would be in a deployment. A repo whose `scenarios/` or `tests/`
holds a symbolic link is refused. Without `--repo` nothing changes.

