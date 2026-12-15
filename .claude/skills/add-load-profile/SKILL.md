---
name: add-load-profile
description: Adds a load profile (a load shape such as a step ramp or a double spike) to the platform - writes scenarios/_profiles/<name>.js against the profile interface, registers it in the profile list, adds its unit test and docs row, and checks it with the tests and the verify command before preparing a PR. Use when the user runs /add-load-profile or asks for a new load shape, ramp, step or spike pattern that the six existing profiles (smoke, load, stress, spike, soak, breakpoint) do not cover.
argument-hint: <description, e.g. "step ramp of 5 steps">
allowed-tools: Read, Edit(/scenarios/**), Edit(/tests/profiles/**), Edit(/docs/scenarios.md), Glob, Grep, Bash(npx vitest run *), Bash(npm test), Bash(npm run scenarios:verify), Bash(npm --prefix app/backend ci), Bash(npm --prefix app/backend run build), Bash(git status *), Bash(git fetch *), Bash(git switch *), Bash(git add *), Bash(git commit *)
---

# Add a load profile

Input: `$ARGUMENTS`, a description of the load shape.

Read `.claude/skills/scenario-rules.md` first and follow it throughout. Before writing, create the
branch `profiles/<name>` as "Branch, commit and PR" there says.

## 1. Design the shape

- Read `scenarios/_profiles/_shared.js` and two existing profiles (`load.js`, `stress.js`). A profile
  is a default export `({ rate, durationSec, latencyMs }) => k6 scenario`, using an arrival-rate
  executor so the load is set in requests per second: `constant(rate, durationSec, latencyMs)` or
  `ramp({ startRate, steps, durationSec, latencyMs, peak })`, where `steps` are
  `[fraction of the duration, target rate]` and `peak` is the highest target (it sizes the VUs).
- `rate` is the peak the user sets in the run form; the stages' durations must add up to
  `durationSec`.
- If the description leaves the shape open (how many steps, how long each, what fraction of the
  rate), ask, with a small table of the stages you propose for a 100 req/s, 600 s run.
- The name is lowercase letters, digits and dashes, and must not be an existing profile.

## 2. Write it

1. `tests/profiles/<name>.test.js`: the stages (durations and targets) for one or two rates and
   durations, that the durations add up to `durationSec`, and the VU sizing for the peak. Follow the
   style of `tests/profiles.test.js`. Run `npx vitest run tests/profiles/<name>.test.js`; it fails.
2. `scenarios/_profiles/<name>.js`, then import it in `scenarios/_profiles/index.js` and add it to
   `profiles`. Run the test again; it passes.
3. Add its row to the profile table in `docs/scenarios.md` ("Profiles and goals"): the shape in a few words,
   and its limits.

If the profile needs a rule a run must meet, say so in the PR: those rules live in
`scenarios/_lib/options.js`, which this skill does not change; `npm run scenarios:verify` enforces them.

## 3. Check

`npm test` and `npm run scenarios:verify` pass; the verify command runs every profile through
`k6 inspect`, so an executor k6 refuses fails there.

## 4. Commit and PR

Stage `scenarios/_profiles/<name>.js`, `scenarios/_profiles/index.js`, `tests/profiles/<name>.test.js`
and `docs/scenarios.md`, commit as `feat: add the <name> load profile`, and open the PR as the rules say.
The PR body shows the stages for one example run.
