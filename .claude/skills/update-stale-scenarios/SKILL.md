---
name: update-stale-scenarios
description: Updates an API's load-test scenarios after its OpenAPI spec changed - diffs each scenario's spec.snapshot.json against the catalog's current spec, adds, changes and removes endpoints inside the generated sections only, keeps hand edits, then runs the verify command and a smoke run and prepares a PR with a per-endpoint change list. Use when the user runs /update-stale-scenarios, or when the catalog shows an API or scenario as outdated and the user wants it brought up to date.
argument-hint: <api> | all outdated
allowed-tools: Read, Edit(/scenarios/**), Edit(/tests/*-sampler.test.js), Edit(/tests/fixtures/**), Glob, Grep, Bash(node scripts/skills/catalog.mjs *), Bash(node scripts/skills/spec-diff.mjs *), Bash(node scripts/skills/smoke-run.mjs *), Bash(npm run scenarios:registry), Bash(npm run scenarios:verify), Bash(npx vitest run *), Bash(npm --prefix app/backend ci), Bash(npm --prefix app/backend run build), Bash(git status *), Bash(git fetch *), Bash(git switch *), Bash(git add *), Bash(git commit *), Bash(node scripts/verify-scenarios.mjs --repo *), Bash(node scripts/test-repo.mjs --repo *), Bash(node scripts/new-scenario-repo.mjs *), Bash(gh search repos *), Bash(git -C * status *), Bash(git -C * fetch *), Bash(git -C * switch *), Bash(git -C * add *), Bash(git -C * commit *), Bash(node scripts/skills/changed.mjs --repo *), Bash(sh scripts/dev-kind.sh --repo *)
---

# Update stale scenarios

Input: `$ARGUMENTS`, an API name from the catalog, or `all outdated`.

Read `.claude/skills/scenario-rules.md` first and follow it throughout. Before writing, create the
branch `scenarios/<api>-update` as "Branch, commit and PR" there says.

## Pick the repo

Follow "Which repo the scenarios go in" in the rules. `<repo>` below is the chosen repo's path; run git there with
`git -C <repo> ...`, and replace `npm run scenarios:registry` and `npm run scenarios:verify` with the two `--repo`
checks from the rules.

## 1. Pick the scenarios

- `all outdated`: `node scripts/skills/catalog.mjs list --status outdated`, then one API at a time,
  each on its own branch and PR.
- For one API, `node scripts/skills/catalog.mjs api <api>` lists its `scenarios` with their `specHash`
  and `status`; update those whose status is `outdated`. If none is, say so and stop.
- If the current instances run different versions (`versionCount` above 1), ask which instance the
  scenarios should follow; the default is the newest version.

## 2. Diff the spec

For each outdated scenario `<name>`:

1. `node scripts/skills/catalog.mjs spec <api> --out /tmp/<name>.spec.new.json [--instance <namespace/service>]`
   fetches the current spec and prints its `specHash`.
2. `node scripts/skills/spec-diff.mjs scenarios/<name>/spec.snapshot.json /tmp/<name>.spec.new.json --manifest scenarios/<name>/manifest.yaml`
   lists the endpoints `added` to the spec, and the `removed` and `changed` ones the scenario covers,
   each changed one with the operation fields that differ (`parameters`, `requestBody`, `responses`,
   `pathParameters`, ...). Run it again with `--markdown` for the PR's change list.

## 3. Apply the changes

Edit only between `// restless:begin <key>` and `// restless:end <key>`; everything outside is the user's.

- Changed: rewrite that endpoint's section for the new parameters, body or responses. If a value the
  user gave outside the markers no longer fits, ask.
- Removed: delete its section, its `mix` entry and its `endpoints` (and `writeEnabled`) entry in the
  manifest. If hand-written code outside the markers calls it, ask before removing.
- Added: a read endpoint goes into `<api>`, a write endpoint into `<api>-writes` only after the user
  agreed to it; add the section, the `mix` entry and the manifest entry. When `<api>-writes` does not
  exist yet, create it as `generate-scenarios` does: its folder, `manifest.yaml` with `writeEnabled`,
  its own `spec.snapshot.json`, `requests.js` with `teardown`, then `npm run scenarios:registry`. Endpoints another scenario of
  the API already covers are not added again.
- Keep the `mix` weights adding up to 1, and give the user's weights to the endpoints that remain.
- Run the `catalog.mjs spec` command of step 2 again with `--out scenarios/<name>/spec.snapshot.json`
  to replace the snapshot, and set `specHash` in the manifest to the printed hash. A scenario
  without endpoint changes still gets the new snapshot and hash.
- Run `npm run scenarios:registry` and `npm run scenarios:verify` until it passes.
- When `tests/` has tests for the scenario (search `tests/` for the scenario's name), run each with
  `npx vitest run <file>` and fix the scenario until they pass.

## 4. Smoke run

`node scripts/skills/smoke-run.mjs --scenario <name> [--scenario ...] --started-by update-stale-scenarios`,
as in `generate-scenarios`. Ask before changing a goal.

## 5. Commit and PR

Commit, then ask before push and PR, as "Branch, commit and PR" in the rules says, with a message
such as `fix: update scenarios for <api> to its current spec`. The PR body includes the change list
from `spec-diff.mjs --markdown` for each scenario.

Report: per scenario the change list, sections you could not update automatically and why, the
verify result, the smoke run's id and state, and the PR link.
