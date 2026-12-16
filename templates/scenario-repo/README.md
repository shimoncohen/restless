# @@NAME@@

Load-testing scenarios for RESTless. The repo is built into one image, which a deployment loads
next to the platform's own scenarios.

## Write scenarios

Clone the platform repo (`shimoncohen/restless`) and use its scenario skills in
`.claude/skills/`; tell the skill which repo to write to. The platform's verify, test and changed scripts take
`--repo <path to this repo>`.
Scenarios go in `scenarios/<name>/`, their tests in `tests/`.
The platform's [Your first scenario repo](https://github.com/shimoncohen/restless#your-first-scenario-repo) guide
lists every step from this repo to a deployed image.

## Check locally

From the platform repo, after `npm ci` there:

    node scripts/verify-scenarios.mjs --repo <path to this repo>
    node scripts/test-repo.mjs --repo <path to this repo>

CI runs the same two checks inside the runner image on every push and pull request.

## Change the runner version

Edit `runner` in `restless-scenarios.yaml`. CI and the image build both read it from there.
The `RESTLESS_RUNNER_IMAGE` Actions variable replaces the runner image name that `new-scenario-repo.mjs` wrote into
`.github/workflows/ci.yml`.

## The runner image must be public

CI pulls the runner image without logging in, and the release build pulls it as the base of this repo's image. Keep
the runner's package public. If it has to be private, add a login for its registry to the workflow first.

## Release

Push a tag that starts with `v`. CI builds the image and pushes it as `<registry>/<repo>:<tag>`. The registry is the
`REGISTRY` Actions variable, by default `ghcr.io/<owner>`. Names on GHCR must be lowercase, so CI lowercases the
registry and the repo name.

To push somewhere other than GitHub's registry, set `REGISTRY` and both `REGISTRY_USER` and `REGISTRY_TOKEN`
secrets; the release fails if only one secret is set. The GitHub token is never sent to another registry.

## Deploy

Add the image to `appConfig.kubernetes.scenarioImages` in the deployment's values. The cluster must be able to pull
it: on GHCR, make the package visible to the cluster (public, or with a pull secret).

    appConfig:
      kubernetes:
        scenarioImages:
          - <registry>/<repo>:<tag>

After each deploy, start a short smoke run of every scenario in the image: the `smoke` profile, a low rate, about
30 seconds each. This repo's tests use made-up hosts that need no token, so a target or source that needs a token,
or that the cluster can't reach, only fails on the cluster.
