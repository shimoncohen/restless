---
name: generate-scenarios
description: Generates load-test scenarios (scenarios/<name>/manifest.yaml, requests.js and spec.snapshot.json) for an API in the platform's catalog, from its OpenAPI spec, or from cURL commands or a HAR recording for an API without one, then runs the verify command and a smoke run and prepares a PR. Use when the user runs /generate-scenarios, or asks to create, write or add scenarios or load tests for an API or for every API the catalog shows as missing.
argument-hint: <api> | all missing
allowed-tools: Read, Edit(/scenarios/**), Edit(/tests/*-sampler.test.js), Edit(/tests/fixtures/**), Glob, Grep, Bash(node scripts/skills/catalog.mjs *), Bash(node scripts/skills/har.mjs *), Bash(node scripts/skills/smoke-run.mjs *), Bash(npm run scenarios:registry), Bash(npm run scenarios:verify), Bash(npx vitest run *), Bash(npm --prefix app/backend ci), Bash(npm --prefix app/backend run build), Bash(git status *), Bash(git fetch *), Bash(git switch *), Bash(git add *), Bash(git commit *), Bash(node scripts/verify-scenarios.mjs --repo *), Bash(node scripts/test-repo.mjs --repo *), Bash(node scripts/new-scenario-repo.mjs *), Bash(gh search repos *), Bash(git -C * status *), Bash(git -C * fetch *), Bash(git -C * switch *), Bash(git -C * add *), Bash(git -C * commit *), Bash(node scripts/skills/changed.mjs --repo *), Bash(sh scripts/dev-kind.sh --repo *)
---

# Generate scenarios

Input: `$ARGUMENTS`, an API name from the catalog, or `all missing`.

Read `.claude/skills/scenario-rules.md` first and follow it throughout. Before writing, create the
branch `scenarios/<api>` as "Branch, commit and PR" there says.

## Pick the repo

Follow "Which repo the scenarios go in" in the rules. `<repo>` below is the chosen repo's path; run git there with
`git -C <repo> ...`, and replace `npm run scenarios:registry` and `npm run scenarios:verify` with the two `--repo`
checks from the rules.

## 1. Pick the APIs

- `all missing`: `node scripts/skills/catalog.mjs list --status missing`. Work through the names one at
  a time, each on its own branch and PR. An API whose status is `outdated` needs
  `update-stale-scenarios` first; say so and skip it.
- One API: `node scripts/skills/catalog.mjs api <api>`. It shows the instances, the endpoints with
  `isWrite` and `status`, and the scenarios that already cover them. Generate only for endpoints whose
  status is `missing`; when `<api>` or `<api>-writes` already exists, add them to it as new sections.
  If none is missing, say so and stop.

## 2. Get the spec

- With a `specHash` on the API: `node scripts/skills/catalog.mjs spec <api> --out scenarios/<api>/spec.snapshot.json`
  writes the newest spec version, which the catalog's endpoints come from, and prints its `specHash`
  and endpoints. If the current instances run different versions (`versionCount` above 1), ask which
  instance to generate from and pass `--instance <namespace/service>`. The write scenario gets its own copy of
  the same snapshot.
- Without a spec (`specHash` is null, for example GeoServer or MapProxy added by base URL): ask the
  user for cURL commands or a HAR file. For a HAR file, `node scripts/skills/har.mjs <file> <baseUrl>`
  lists methods, paths with id-like segments masked as `{id}`, query parameter names, status and
  body shape (value types only). It never reads headers or cookies, prints no body value, and
  prints a query value only when the rules' "Values from recordings" allows. From cURL commands, drop
  every header and cookie. Keep what "Values from recordings"
  in the rules allows. Set `source` to `har` or `curl`, and leave out `specHash` and the snapshot.
- A browser recording of a flow (a page that creates something, then reads it), with or without a spec: follow
  "Flows from recordings" in the rules. Ask the user to record against a test environment, with Chrome's
  DevTools (Network tab, Export HAR, which leaves out cookies and the `Authorization` header) or k6 Studio.

## 3. Write the scenarios

- Read endpoints (`GET`, `HEAD`) go to `scenarios/<api>/`; write endpoints to `scenarios/<api>-writes/`,
  but only those the user agreed may run against the target environment (ask once, listing them).
- `manifest.yaml`: `service` is the API name exactly as in the catalog, `endpoints` lists every
  endpoint the scenario sends, with `operationId` when the spec has one, and `writeEnabled` lists the
  write endpoints of the write scenario.
- `auth`: when the spec declares a security scheme the endpoints use, set `auth.in` and `auth.name`
  from it (an API key header or query parameter, or `Authorization` for bearer tokens). Never a value.
- For a HAR, cURL or base-URL-only API, ask whether it needs auth and which Secret holds the token,
  then set `auth` as above.
- `requests.js`: the layout in the rules, one marked section per endpoint plus `mix` (or `flow` for a
  flow), and `teardown` in the write scenario. Build values from the spec's constraints with the helper, and write a
  `sampler` when valid values depend on the target's data (see the rules). When they live in another
  service, ask the user which cataloged API holds them and what its list request returns, then
  declare a `sources` entry as the rules say. Ask only for limits the spec lacks and discovery cannot find.
- Run `npm run scenarios:registry`, then `npm run scenarios:verify`. Fix every problem it reports and
  run it again until it passes.
- When `tests/` has tests for the scenario (search `tests/` for the scenario's name), run each with
  `npx vitest run <file>` and fix the scenario until they pass.

## 4. Smoke run

`node scripts/skills/smoke-run.mjs --scenario <api> [--scenario <api>-writes] --started-by generate-scenarios`.
The target is the catalog's instance of the API in that environment; when it has none, ask the user
for the base URL and pass `--target <scenario or API>=<url>`. When the run fails, read `failedGoals` and
`reason`, fix the scenario (a wrong path, body or check; checks use `ctx.check`, see scenario-rules.md), and run it again. Ask before changing a goal.
Then set each manifest's `expectedLatencyMs` to the smoke run's measured p95, rounded up to 50 ms,
and run `npm run scenarios:verify` again.

## 5. Commit and PR

Commit, then ask before push and PR, as "Branch, commit and PR" in the rules says.

Report: the scenarios written, the endpoints each covers, endpoints left out and why, the verify
result, the smoke run's id and state, and the PR link.
