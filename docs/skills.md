# Agent skills

The Claude Code skills in `.claude/skills/` that write and check scenarios, the rules they follow, and the scripts they
call. The README has the one-line list; this page has the detail.

## Contents

- [Commands](#commands)
- [Environment and smoke runs](#environment-and-smoke-runs)
- [Scripts](#scripts)

## Commands

Five Claude Code skills in `.claude/skills/` write and check scenarios. Run them in Claude Code from
the repo root; the Catalog page shows the command to copy for an API that needs one.

| Command | Does |
|---|---|
| `/generate-scenarios <api>` or `all missing` | Reads the API from the catalog, writes `scenarios/<api>/` (reads) in the scenario repo you pick and, after you agree, `scenarios/<api>-writes/` (writes with teardown), plus `tests/<scenario>-sampler.test.js` and its recorded request and answer in `tests/fixtures/` when values come from another service, runs the verify command, those tests and a smoke run, and prepares a PR |
| `/update-stale-scenarios <api>` or `all outdated` | Diffs each outdated scenario's `spec.snapshot.json` against the current spec, rewrites only the generated sections, and puts a per-endpoint change list in the PR |
| `/add-load-profile <description>` | Writes a profile in `scenarios/_profiles/`, registers it, adds its test in `tests/profiles/` and its row in [Profiles and goals](scenarios.md#profiles-and-goals) |
| `/add-suite <traffic mix>` | Writes `scenarios/_suites/<name>.yaml`, runs the verify command and a suite smoke run |
| `/verify-integration` | Runs the verify command and a smoke run of each scenario and suite the branch changed, and reports failures with fixes; changes nothing |

The rules they share are in `.claude/skills/scenario-rules.md`. They ask before they push or open a
PR, and when the spec leaves something open, such as test data or which endpoints may write.
## Environment and smoke runs

They reach the backend at `RESTLESS_BACKEND_URL` (default `http://localhost:8080`) in the environment
`RESTLESS_ENV` (default `dev`). Smoke runs go only to `dev` or `local`, never to an environment marked
production, at 1 request per second for 30 seconds through `POST /runs`. The backend reads scenarios
at startup and the pods run the runner image, so to smoke-run a scenario that is not merged, run
`sh scripts/dev-kind.sh`, restart the backend, and use `RESTLESS_ENV=local`. With
`kubernetes.scenarioImages` set, the scenarios come from those images instead (see
[Scenario images](scenario-repos.md#scenario-images)).

## Scripts

The deterministic steps are scripts, each with tests in `tests/`:

- `node scripts/skills/catalog.mjs list|api|spec|repos`: the catalog's APIs, one API, one instance's
  spec written to a file (it checks the spec's hash), or the deployed scenario repos. `repos --api <api>`
  adds `holdsApi: true` to each repo that holds one of that API's scenarios. It names an unreachable
  backend and a response that is not JSON.
- `node scripts/skills/spec-diff.mjs <old> <new> [--manifest <file>] [--markdown]`: added, removed and
  changed endpoints between two specs, following `$ref`s.
- `node scripts/skills/smoke-run.mjs --scenario <name>... | --suite <name> [--target <scenario or API>=<url>]`:
  starts a smoke run, waits for it, and exits 0 only when it passed. A scenario's target is the first base URL the
  backend lists for the manifest's `service`, and a source's the first it lists for the source's `api` (see
  [Target URLs](scenarios.md#target-urls)). `--target` overrides one, keyed by the scenario's name or the source's
  `api`; its URL need not be one the backend lists, but the run is refused when its host is not on the environment's
  `allowedHosts`.
- `node scripts/skills/changed.mjs [--base <ref>]`: the scenarios, suites and profiles a branch
  changed. It refuses a base that starts with `-`.
- `node scripts/skills/har.mjs <file.har> [<base URL>]`: the endpoints of a HAR recording, leaving out
  static files: scripts, styles, fonts and pages, known by their resource type or by their file extension
  even when the page fetched them by XHR. Images count as static only without a base URL; under one they are kept,
  since a tile server serves them as its API. It keeps `.json` paths, since APIs serve them too. It prints
  methods, paths with id-like segments masked as `{id}`, status, body shape (value types only) and
  query parameters. A query value is shown only when it is a plain word under a name that does not
  look like auth; every other value, and all body values, never appear and the skill asks you for
  them. It never prints headers or cookies. With `--flow` it prints the calls in the order they were recorded,
  one step each with the same fields, except that a reused query value is never shown. For each value a call sends
  that an earlier response returned (an id in the path, a query value, a header such as a token, a body field), it
  prints a link naming the earlier step and the response field, never the value. It also names the headers and query
  parameters that look like auth, and counts the static files and calls to other hosts it dropped.
