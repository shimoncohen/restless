# Contributing to RESTless

How to run the tests and the end-to-end checks, and how a release is cut. Commits follow Conventional Commits, because
the release tooling reads them.

## Contents

- [Running the tests](#running-the-tests)
- [Releases](#releases)

## Running the tests

Install the root packages first: `npm ci`.

- `npm test`: the unit tests (Vitest), including the chart tests.
- `npm run scenarios:verify`: checks this repo's scenarios. It needs the backend build; see
  [Checks](docs/scenarios.md#checks) for what it covers and how to prepare.
- `npm run test:e2e`: runs the passing, failing and flow examples through Compose and checks the exit codes, the result
  files and the goal verdicts (`sh scripts/e2e-local.sh`). It needs Docker with Compose.
- `sh scripts/e2e-kind.sh`: installs the chart into a kind cluster and checks the running backend through its API.
  It needs helm, Docker and the root npm packages (`npm ci`). It deletes the cluster afterwards if it created it;
  otherwise it uninstalls the release and deletes namespace `restless`. The checks are listed in
  [Backend on a local kind cluster](docs/backend.md#backend-on-a-local-kind-cluster).

The backend and the frontend have their own commands, run from `app/backend` and `app/frontend`: see
[Backend](docs/backend.md#backend) and [Web UI](docs/web-ui.md#web-ui). CI runs all of these on every pull request.

## Releases

The app and the runner image are versioned on their own, so a new scenario does not release the
app. release-please keeps one release PR on `master` for both parts, built from the Conventional
Commit messages. Its title names the app's new version when the app has changes, and its description lists each
part's version:

| Part | Changes under | Tag | Publishes |
|---|---|---|---|
| App | everything except `scenarios/` | `app-vX.Y.Z` | the image `ghcr.io/<owner>/<repo>:vX.Y.Z` and the chart `oci://ghcr.io/<owner>/charts/restless:X.Y.Z` |
| Scenarios | `scenarios/` | `scenarios-vX.Y.Z` | the image `ghcr.io/<owner>/<repo>-runner:vX.Y.Z` |

`<owner>` is the repo's owner in lower case and `<repo>` the repo's name. Merging a release PR tags
the release, and the tag builds and pushes that part to GHCR with the workflow's own `GITHUB_TOKEN`.
release-please itself needs a fine-grained personal access token for this repo, with read and write
access to contents, issues and pull requests, stored as the `GH_PAT` Actions secret: with the
built-in token, its tags start no build and CI on its PRs waits for approval. Check each package's
visibility on GitHub: a cluster pulls a private package only with a pull secret
(`cloudProvider.imagePullSecretName` for the backend, `appConfig.kubernetes.imagePullSecrets` for run pods).

The root `Dockerfile`, `docker/`, `package.json`, `package-lock.json`, `vitest.config.js` and `scripts/`
belong to the runner image but sit outside `scenarios/`, so a change there releases the app; follow it
with a `scenarios/` change to release the runner image.

