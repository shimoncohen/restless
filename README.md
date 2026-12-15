# RESTless

AI-native API testing: load, stress, spike, soak and breakpoint testing for HTTP APIs, built on k6.

RESTless is for teams that own HTTP APIs and want repeatable performance tests without writing k6 scripts by hand. A
backend starts each test as a Kubernetes Job, judges the results against your goals and shows them in a web UI, and
Claude Code skills write the scenarios from your APIs' OpenAPI specs.

## Contents

- [Requirements](#requirements)
- [Quickstart](#quickstart)
- [Your first scenario repo](#your-first-scenario-repo)
- [Agent skills](#agent-skills)
- [Documentation](#documentation)
- [License](#license)

## Requirements

- Node: `node --version` must print the version in `.nvmrc` (https://nodejs.org; `nvm install` reads it). CI uses the same file, so a matching npm keeps lockfiles in sync.
- Docker with Compose: `docker compose version` must succeed (https://docs.docker.com/get-docker/).

## Quickstart

Run the example scenario against a local echo service:

```bash
npm ci
sh scripts/run-local.sh examples/httpbin-pass.json
```

The script starts the echo service (go-httpbin), waits until it answers and runs the scenario in the runner image. You
see k6's output, and the live k6 dashboard is at http://localhost:5665 while it runs. The run ends with every failed
goal listed, or none. Results land in `results/` in this repo (`summary.json`, `report.html`, `samples.csv.gz` and
`exit_code`). Stop the echo service afterwards with `docker compose down`.

The files and the exit codes are described in [Local run results](docs/scenarios.md#local-run-results).

## Your first scenario repo

Scenarios live in scenario repos, one per team or API group. Each repo builds into one image that a deployment loads.
To go from an empty folder to a deployed image:

1. Create the repo's files. From a checkout of this repo, run the command below, where `<name>` is lowercase letters,
   digits and dashes and `<url>` is the repo's GitHub URL:

   ```bash
   node scripts/new-scenario-repo.mjs <dir> --name <name> --git-url <url>
   ```

   `<dir>` must not exist or be empty. It gets the marker file `restless-scenarios.yaml`, a `Dockerfile`, a CI workflow
   in `.github/workflows/ci.yml`, a README and empty `scenarios/` and `tests/` folders, pinned to this repo's runner
   version.
2. Create the GitHub repo and push `<dir>` to its `main` branch. On every push and pull request, its CI runs the two
   checks of step 4 inside the runner image, which it pulls without logging in, so the runner's package must be
   public.
3. Write a scenario in `<dir>/scenarios/<name>/`. Either run Claude Code in this repo and use the `generate-scenarios`
   skill, telling it to write to `<dir>`, or write the files by hand as described in
   [Writing a scenario](docs/scenarios.md#writing-a-scenario).
4. Check it locally. After `npm ci` in this repo, run:

   ```bash
   node scripts/verify-scenarios.mjs --repo <dir>
   node scripts/test-repo.mjs --repo <dir>
   ```

5. Try it on a local kind cluster. This needs node on the host (`command -v node`) and the requirements in
   [Backend on a local kind cluster](docs/backend.md#backend-on-a-local-kind-cluster):

   ```bash
   sh scripts/dev-kind.sh --repo <dir>
   ```

   It builds the repo's image, loads it into kind and prints the `scenariosDir` and `scenarioImages` lines for the
   backend's config.
6. Release: push a tag that starts with `v`, such as `v0.1.0`. CI builds the image on the runner image and pushes it as
   `ghcr.io/<owner>/<repo>:<tag>`, both lowercased. The scenario repo's README explains how to push to another
   registry.
7. Deploy: add the image to `appConfig.kubernetes.scenarioImages` in the deployment's values. Both the backend pod
   and the run pods pull it. For a private package, create a pull Secret in the run namespace and list it in
   `appConfig.kubernetes.imagePullSecrets`, and set `cloudProvider.imagePullSecretName` for the backend pod. See [Deploy with Helm](docs/deploy.md) and
   [Scenario repos and scenario images](docs/scenario-repos.md).

## Agent skills

Five Claude Code skills in `.claude/skills/` write and check scenarios. Run them in Claude Code from the root of this
repo. They talk to a running backend; to start one locally, see
[Backend on a local kind cluster](docs/backend.md#backend-on-a-local-kind-cluster). The details are in
[docs/skills.md](docs/skills.md).

- `/generate-scenarios`: writes scenarios for an API in the catalog, from its OpenAPI spec, cURL commands or a HAR
  recording.
- `/update-stale-scenarios`: brings the scenarios of an API up to date after its spec changed.
- `/add-load-profile`: adds a load profile, a new load shape.
- `/add-suite`: saves a mix of scenarios as a suite that can be rerun.
- `/verify-integration`: checks the scenarios a branch changed, with smoke runs, and changes nothing.

## Documentation

| File | Covers |
|---|---|
| [docs/scenarios.md](docs/scenarios.md) | Writing a scenario, random values, run configs, profiles and goals, checks, local results |
| [docs/scenario-repos.md](docs/scenario-repos.md) | Scenario images, the marker file, the runner version check, trying a repo on kind |
| [docs/skills.md](docs/skills.md) | The agent skills, the rules they share and the scripts they call |
| [docs/backend.md](docs/backend.md) | The backend: discovery, runs, results, API, configuration, local kind cluster |
| [docs/deploy.md](docs/deploy.md) | Installing with the Helm chart: prerequisites, values, upgrades |
| [docs/web-ui.md](docs/web-ui.md) | The web UI and its live view |
| [docs/specs/2026-12-10-scenario-repos-design.md](docs/specs/2026-12-10-scenario-repos-design.md) | The design of scenario repos |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Running the tests and the kind end-to-end check, and releases |

## License

MIT, see [LICENSE](LICENSE).
