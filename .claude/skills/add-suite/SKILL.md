---
name: add-suite
description: Adds a saved mixed run (a suite in scenarios/_suites/<name>.yaml) - several scenarios with their profiles, rates, durations and goals - then runs the verify command and a suite smoke run and prepares a PR. Use when the user runs /add-suite, or describes a traffic mix to save and rerun, such as "80% catalog reads at 200 req/s with 20% exports at 10 req/s for an hour".
argument-hint: <traffic mix>
allowed-tools: Read, Edit(/scenarios/**), Glob, Grep, Bash(node scripts/skills/smoke-run.mjs *), Bash(npm run scenarios:verify), Bash(npm --prefix app/backend ci), Bash(npm --prefix app/backend run build), Bash(git status *), Bash(git fetch *), Bash(git switch *), Bash(git add *), Bash(git commit *)
---

# Add a suite

Input: `$ARGUMENTS`, a traffic mix.

Read `.claude/skills/scenario-rules.md` first and follow it throughout. Before writing, create the
branch `suites/<name>` as "Branch, commit and PR" there says.

## 1. Map the mix to items

- A suite is `name`, `items` and optional `overall` goals (schema:
  `scenarios/_schema/suite.schema.json`; example: `scenarios/_suites/httpbin-mix.yaml`). Each item is
  a scenario, a profile, a peak `rate` in requests per second, a `durationSec` and optional `goals`
  that override the scenario's defaults.
- Use only scenarios in `scenarios/` and profiles in `scenarios/_profiles/index.js`. If the mix needs
  a scenario that does not exist, say which and stop: `generate-scenarios` makes it first.
- Turn shares into rates: 80% of 250 req/s is an item at 200. Ask when the total rate, the duration
  or the profile is not given; say what you would choose.
- The rules a run must meet are in `scenarios/_lib/options.js`; `npm run scenarios:verify` enforces
  them. Goals are limited to what the manifest schema knows.

## 2. Write and check

Write `scenarios/_suites/<name>.yaml`, then run `npm run scenarios:verify` until it passes; it checks
that every scenario and profile exists and that the items pass the run rules.

## 3. Smoke run

`node scripts/skills/smoke-run.mjs --suite <name> --started-by add-suite` runs each item of the suite
at 1 req/s for 30 s with the scenarios' default goals, so it proves the items run together, not the
suite's rates or goals. Handle a failure as in `generate-scenarios`.

## 4. Commit and PR

Stage `scenarios/_suites/<name>.yaml`, commit as `feat: add the <name> suite`, and open the PR as the
rules say. The PR body lists the items with their rates, durations and goals, and the total peak rate.
