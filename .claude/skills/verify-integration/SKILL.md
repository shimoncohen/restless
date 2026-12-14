---
name: verify-integration
description: Checks the current branch's scenario changes without changing anything - runs the verify command, works out which scenarios and suites the branch changed, smoke-runs each against dev or the local kind cluster, and reports every failure with a proposed fix. Use when the user runs /verify-integration, or asks whether a branch's scenarios, suites or profiles work before a PR or merge.
allowed-tools: Read, Glob, Grep, Bash(npm run scenarios:verify), Bash(npm --prefix app/backend ci), Bash(npm --prefix app/backend run build), Bash(npm test), Bash(node scripts/skills/changed.mjs *), Bash(node scripts/skills/smoke-run.mjs *), Bash(git status *), Bash(git fetch *)
---

# Verify integration

Input: none. This skill changes no tracked file, commit or branch; it only reports.

Read `.claude/skills/scenario-rules.md` first; its smoke-run rules apply.

## 1. What changed

`git fetch origin`, then `node scripts/skills/changed.mjs` (add `--base <ref>` when the branch is not
based on `origin/master`). It lists the changed files, including uncommitted and new ones, the
changed `scenarios`, `suites` and `profiles`, and `all: true` when shared code changed (`_lib`,
`_schema`, the smoke profile or `_profiles/_shared.js`), in which case `scenarios` holds every
scenario. With more than five scenarios to smoke-run, list them and ask which to run.

## 2. Checks

1. `npm run scenarios:verify`.
2. When profiles or anything under `tests/` changed: `npm test`.
3. One smoke run per changed scenario, one after another, then one per changed suite:
   `node scripts/skills/smoke-run.mjs --scenario <name> --started-by verify-integration` and
   `node scripts/skills/smoke-run.mjs --suite <name> --started-by verify-integration`. A new profile
   gets no smoke run: smoke runs use the smoke profile, and the verify command already ran the new
   one through `k6 inspect`.

Run every check even after one fails.

## 3. Report

A table with one row per check: what ran, passed or failed, and for a smoke run its id and state.
For each failure, the cause from the output (`reason`, `failedGoals`, the verify line) and the fix you
propose, with the file and line. A check that could not run says why (for example, the backend does
not list a new scenario yet). Change nothing yourself.
