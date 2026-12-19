# Rules for the scenario skills

Every scenario skill (`generate-scenarios`, `update-stale-scenarios`, `add-load-profile`, `add-suite`,
`verify-integration`) follows these rules. The shared contract is `npm run scenarios:verify`: a change
is done only when it passes. CI runs the same command on every PR.

The verify command checks the scenarios with the backend's built scenario source, so the backend
must be built in this checkout: when it reports `app/backend/dist is missing`, or after the backend
code changed, run `npm --prefix app/backend ci` and `npm --prefix app/backend run build`, then
verify again.

## Where the platform is

The helper scripts in `scripts/skills/` talk to the platform's backend:

- `RESTLESS_BACKEND_URL` is the backend (default `http://localhost:8080`), and `RESTLESS_ENV` the environment
  (default `dev`). Pass `--backend` and `--env` only when the user named them.
- On a developer machine the backend runs against the local kind cluster, in the environment `local`
  (see `docs/backend.md`, "Backend on a local kind cluster").

## Which repo the scenarios go in

Scenarios live in a scenario repo, not in this one: this repo keeps only the platform's examples, and gets a
scenario only when the user asks for an example. `generate-scenarios` and `update-stale-scenarios` choose the repo
first, in this order:

1. `node scripts/skills/catalog.mjs repos [--api <api>]` lists the repos the backend loaded; with `--api`, each
   shows whether it holds that API's scenarios. Suggest the repo that does. Otherwise list the loaded repos and ask.
2. If none fits, or the backend has no repos, run `gh search repos --topic restless-scenarios`, list what it finds and ask.
3. Otherwise offer a new repo. Ask for its name (lowercase letters, digits and dashes) and whether it is public or
   private, then run `node scripts/new-scenario-repo.mjs <dir> --name <name> --git-url <url>`. Run `gh repo create`
   only after the user's explicit yes to the exact command (owner, name, visibility). Then add the topic
   `restless-scenarios` to it and push the first commit.

A repo that is not on disk is looked for under `~/Documents` (top level, then one level deeper) by the `name` in its
`restless-scenarios.yaml`, and cloned into `~/Documents/<repo name>` when missing. Below, `<repo>` is the chosen repo's
path, and `scenarios/` and `tests/` mean its folders. A smoke run needs the backend to have the repo loaded: on a
local kind cluster that is `sh scripts/dev-kind.sh --repo <repo>`.

Edits in an external repo prompt for permission, unless the user has granted that path. `add-suite` and
`add-load-profile` always write this repo's `scenarios/_suites` and `scenarios/_profiles`, which every repo shares,
so none of the `<repo>` rules apply to them.

## What you may write

- Only files under `<repo>/scenarios/`. `add-load-profile` may also write its own test,
  `tests/profiles/<name>.test.js`, and its row in the profile table of `docs/scenarios.md`. `generate-scenarios`
  and `update-stale-scenarios` may also write a scenario's sampler and source tests,
  `tests/<scenario>-sampler.test.js`, the answers those tests read, `tests/fixtures/<api>-<request>.json`,
  and the request each answer came from, `tests/fixtures/<api>-<request>.request.json`.
- In this repo, run `npm run scenarios:registry` after adding, renaming or removing a scenario; it rewrites
  `scenarios/_registry.js`. Never edit that file by hand. A scenario repo has no registry file: its image build
  makes one.
- Check a scenario repo with `node scripts/verify-scenarios.mjs --repo <repo>` and
  `node scripts/test-repo.mjs --repo <repo>` instead of `npm run scenarios:verify` and `npx vitest run`.
- Never write a token, password, cookie or key into any file, a commit or a PR. A scenario that needs
  auth declares it in `manifest.yaml` (`auth.in`, `auth.name`, and `auth.tokenEnv` when the token is
  not in `RESTLESS_AUTH_TOKEN`); the run passes the token as an environment variable. A source that needs
  the same token declares `sources.<name>.auth` (`in` header or query, and `name`); it never sets a token itself.

## A scenario

`scenarios/<name>/` holds:

- `manifest.yaml`, checked against `scenarios/_schema/manifest.schema.json`: `name` (the folder name),
  `service` (the catalog API name), `source` (`openapi`, `har`, `curl` or `manual`), `specHash` (for
  `openapi`: the hash `catalog.mjs spec` printed), `expectedLatencyMs`, `memoryPerVuMi`, `endpoints`,
  `writeEnabled`, `auth`, `flowSteps` (for a flow: the number of requests one flow sends), and `goals`.
- `requests.js`, which exports `iterate(ctx, data)` and, with writes, `teardown(ctx, data)`.
- `spec.snapshot.json` for `source: openapi`: the spec it was generated from, as `catalog.mjs spec`
  wrote it. The verify command checks that its hash is the manifest's `specHash`.

A scenario reads (`GET`, `HEAD`) or writes, not both, except a flow that writes (see "Flows from
recordings"). For an API named `<api>`, the read scenario is
`<api>` and the write scenario is `<api>-writes`. `ctx.send` is allowed in every scenario that lists
any `writeEnabled` endpoint, so a write scenario must stay to the endpoints it lists. On several
pods, `setup` and `teardown` run once, on pod 0, and the other pods get what `setup` returned through
the backend: it must not hold secrets and must stay under 1 MB as JSON.

### requests.js layout

Generated code sits between marker comments, one section per endpoint plus the `mix` section.
`update-stale-scenarios` replaces only what is between `// restless:begin <key>` and `// restless:end <key>`,
so anything outside the markers is the user's and is kept. Test data the user gave goes outside the
markers too. The verify command checks that markers pair up and that each endpoint section is in the
manifest's `endpoints`.

```js
// Test data the user confirmed; kept by updates.
const DATA = { petId: 'p-1' };

// restless:begin GET /pets
function listPets(ctx) {
  const res = ctx.get('/pets?limit=10', { tags: { name: 'GET /pets' } });
  ctx.check(res, { 'GET /pets is 200': (r) => r.status === 200 });
}
// restless:end GET /pets

// restless:begin GET /pets/{petId}
function getPet(ctx) {
  const res = ctx.get(`/pets/${DATA.petId}`, { tags: { name: 'GET /pets/{petId}' } });
  ctx.check(res, { 'GET /pets/{petId} is 200 with a name': (r) => r.status === 200 && r.json('name') !== undefined });
}
// restless:end GET /pets/{petId}

// restless:begin mix
const MIX = [
  [0.7, listPets],
  [0.3, getPet],
];
// restless:end mix

export function iterate(ctx) {
  let pick = Math.random();
  for (const [weight, request] of MIX) {
    pick -= weight;
    if (pick < 0) return request(ctx);
  }
  return MIX[MIX.length - 1][1](ctx);
}
```

- Tag every request with `name: '<METHOD> <path as in the spec>'`, so results group by endpoint.
- Check the status the spec documents for success, and one field of the body when the spec gives
  a schema. Check only through `ctx.check(value, { name: fn })`, never k6's `check`: only
  `ctx.check` feeds the run page's live check rate per item, and the verify command fails a
  scenario that imports `check` from `'k6'`.
- Scenario code runs in k6, not Node or a browser: it has no `URL`, `URLSearchParams`, `fetch`,
  `atob`, `btoa`, `Buffer`, `process` or `structuredClone`. Join paths with plain string code, read
  the environment through `__ENV`, and send requests through `ctx`. The verify command fails a
  scenario that uses one of them.
- Build query and body values with the helper in `scenarios/_lib/values.js`, from the spec's
  constraints: `enum`, `minimum`/`maximum`, `minItems`/`maxItems`. Declare the limits in the manifest's
  `params` (`enum`, `number`, `int`, `list`, `geo`; schema in `manifest.schema.json`) and read them
  through the `params` the sampler receives. Use the spec's `example` and `default` only as a
  fallback, for one fixed value. Where a value has no constraint and discovery cannot find it (most
  path IDs), ask the user; never invent IDs or data. See "Values from recordings".
- When valid values depend on the target's data (an ID that must exist, a point that must have data),
  export a `sampler` from `requests.js`, written exactly as `export const sampler = { ... }` (the backend and the verify command detect only that form), instead of `iterate`, as `scenarios/deliveries-api-writes` does:
  `explore(rng, params)` returns a fresh random input, `near(rng, validInput, params)` a variation of
  an input that worked, `miss(rng, params)` an input expected to find nothing, `classify(res)` returns
  `'valid'`, `'miss'` or `'error'` (a miss is a normal answer, such as a null result or a 404 listed
  in `missStatuses`; an error is a failure), and `send(ctx, input, kind)` sends it. When one request
  carries many values and only some can find data (a list of points), `classify` returns `'valid'` when
  any of them does, and an optional `keep(input, res)` returns only those for `near` to build on, capped to a few (deliveries-api-writes keeps 10): k6 copies every kept input into each VU, so a large one costs memory per VU. The run's request mix (valid, explore, miss, set per run item) then chooses between them. The platform
  probes with `explore` before the load starts and keeps the valid inputs for `near`.
- When valid values live in another cataloged service (the products a catalog lists, with the
  area each covers), declare a `sources` entry in the manifest and a `source` param rather than
  random values, as `scenarios/deliveries-api-writes` does; other params read the drawn item through
  `within` (a point inside a GeoJSON footprint) and `from` (an enum from the item's field), and a
  `miss` draws outside every item with `outsideAll(rng, params.<sourceParam>, '<footprint field>', area, tries)` from `scenarios/_lib/sources.js` (pass the source param itself, not a list of footprints: the items sit in shared memory and `outsideAll` reads only those whose box holds the point). Ask the user which API holds the values, and for one exact list request (a cURL command or URL with every parameter) with the answer the API gave to it;
  the platform sends that request once and reads at most 1000 items from the one answer, so when the API pages (`limit`, `pageSize`, `maxrecords`), the recorded request must set its page size to 1000, or to the API's maximum when that is lower, and the PR says so.
  An API can also serve fewer items than the page size asks for, without saying so (a catalog that returns 200 records when asked for 1000). Compare the recorded answer's item count with the page size it asked for, and with the total when the answer gives one (a `total`, `count` or `numberOfRecordsMatched` field). When the answer holds fewer items than both, the API caps its pages: set the page size to that cap, and state in the PR and the report how many of the total items the source reads (for example "200 of 1029 published models").
  Never guess a request or an answer, nor any part of one (a parameter, a filter's wording, a field name), and never read another repo or deployment values to find them (a follow-up will let the generator do that). A description of what the request does is not the request: ask for the request itself.
  Set `source.api` to that API's catalog name, and save the answer as `tests/fixtures/<api>-<request>.json` and its request as `tests/fixtures/<api>-<request>.request.json` (`method`, `path`, and `query` with every value a string, as sent; `body` too for a POST). The source's `method`, `path`, `query` and `body` copy that request exactly. In `tests/<scenario>-sampler.test.js`, load the source with `loadSources` against that answer and expect the request it sends to equal the recorded one exactly (`toEqual`, not `toMatchObject`), so a source that drifts from what was recorded fails. When the request has to change (a page size, a filter), ask the user for the new request and its answer and replace both files; a smoke run that passes is the only other proof a request works, and it does not replace the recording. In a recorded answer, replace every id, name, URL and other value the user has not said may be copied with a made-up one of the same shape; never change a request's parameters. An answer made by hand to test another shape (a single record, an error) needs no request file. If the API needs the target's token (a header or query parameter), set `sources.<name>.auth: { in, name }`; the token is the run environment's, never written in the manifest. Names are letters, digits and underscores; the JSON paths are dotted names and `[index]`.
- Weights in the `mix` section of requests.js (the share of each endpoint, not the run's request mix) add up to 1. Without other information, give each endpoint the same weight and
  say so in the PR.

### Values from recordings

A HAR or cURL source gives structure and a few plain values. `har.mjs` prints the method, the path
with id-like segments as `{id}`, query parameter names, and body keys with value types. It prints a
query value only when it is a plain word (at most 32 letters, digits, `.`, `-`, `_` or `/`, and not
id-like: numbers, UUIDs, hex strings and any value of 16 or more characters without a `.` count as
id-like) under a name that does not look like auth (`token`, `key`, `secret`, `passw`, `pwd`, `sig`,
`session`, `auth`, `credential`, `jwt`, `bearer`, `otp`, `private`, `cookie`, `code`). Every other
value, and every body value, must be asked for: real IDs for test data, longer or odd-looking query
values, body contents. A query parameter or body field whose name looks like auth is never copied:
the manifest's `auth` setting covers it.

### Flows from recordings

A browser recording can become a flow: one iteration replays the recorded calls in order, passing the
values one call reads from an earlier response.

- Run `node scripts/skills/har.mjs --flow <file> <baseUrl>`. Show the user every step and every reuse
  link ("step 3 path `{id}` = step 1 `$.id`"), and ask them to confirm each link and to drop steps that
  are not part of the flow (polling, analytics, static `.json` files under an assets path such as
  `/Cesium/Assets/`, which the reader keeps because APIs serve `.json` too). A link is a guess from
  matching values, never a fact.
- When it names auth headers or query parameters, ask which Secret holds the token and set `auth`.
  A cookie the cluster's router sets is not auth; ask when unsure.
- Write one section per endpoint, as a function that sends the request, checks it and returns what
  later steps need, then a `flow` section holding `iterate`, which calls them in the recorded order.
  A step whose check fails ends the iteration, since later steps need its answer. No `mix` section, no
  pauses between steps, and no `sampler`. A step that gets no answer fails its check too.
- A flow that writes (the example below creates an order, then reads it) is the write scenario,
  `<api>-writes`: it keeps the reads its flow needs, lists its writes in `writeEnabled` and exports
  `teardown`, which removes what the flow created as in any write scenario. A flow of reads only is
  the read scenario.
- Set `flowSteps` in the manifest to the number of requests one flow sends. A run's rate stays in
  requests per second: the run spreads each flow over `flowSteps` seconds, so a 3-step flow at rate 6
  starts 2 flows a second.
- When the API has a spec and every step's endpoint is in it, generate from the spec as usual
  (`source: openapi`, `specHash`, the snapshot) and take only the order and links from the recording.
  List the recorded endpoints the spec lacks and ask whether to drop them or use `source: har`.
  Without a spec, the flow is `source: har`.
- Never commit the HAR file. Body values still come from the user, as "Values from recordings" says.

```js
// restless:begin POST /orders
function createOrder(ctx) {
  const res = ctx.send('POST', '/orders', { customer: DATA.customer }, { tags: { name: 'POST /orders' } });
  const ok = ctx.check(res, { 'POST /orders is 201 with an id': (r) => r.status === 201 && r.json('id') });
  return ok ? res.json('id') : undefined;
}
// restless:end POST /orders

// restless:begin GET /orders/{id}
function getOrder(ctx, id) {
  const res = ctx.get(`/orders/${id}`, { tags: { name: 'GET /orders/{id}' } });
  ctx.check(res, { 'GET /orders/{id} is 200': (r) => r.status === 200 });
}
// restless:end GET /orders/{id}

// restless:begin flow
export function iterate(ctx) {
  const id = createOrder(ctx);
  if (id === undefined) return;
  getOrder(ctx, id);
}
// restless:end flow
```

### Write scenarios

- Every created thing carries the run ID (`ctx.runId`), for example in its name, so it can be found.
- `teardown(ctx)` removes what the run created, found by the run ID. It runs once, after the load.
  If the API offers no way to find or remove what the run created, ask the user how to clean up; if
  there is none, leave that endpoint out and say so.
- List each write endpoint in `writeEnabled` only after the user agreed that it may run against the
  target environment.

A write and its teardown. `ctx.send(method, path, body, params)` takes a string body, so set the
`Content-Type` header; `teardown(ctx, data)` runs once after the load and may use `ctx.get` and
`ctx.send`, so every endpoint it calls (here `DELETE /items/{id}`) is also in `writeEnabled`:

```js
// restless:begin POST /items
function createItem(ctx) {
  const res = ctx.send('POST', '/items', JSON.stringify({ name: `restless-${ctx.runId}` }), {
    headers: { 'Content-Type': 'application/json' },
    tags: { name: 'POST /items' },
  });
  ctx.check(res, { 'POST /items is 201': (r) => r.status === 201 });
}
// restless:end POST /items

export function teardown(ctx) {
  const found = ctx.get(`/items?name=restless-${ctx.runId}`, { tags: { name: 'GET /items' } });
  for (const item of found.json()) {
    ctx.send('DELETE', `/items/${item.id}`, null, { tags: { name: 'DELETE /items/{id}' } });
  }
}
```

### Goals

Default goals in the manifest, unless the user gave others: `p95Ms` 500, `errorRate` 0.01 and
`checkRate` 0.99. The smoke run shows whether they hold; if one fails,
report the measured value and ask whether to change the goal, rather than changing it yourself.

Set `expectedLatencyMs` from the smoke run: its measured p95, rounded up to the next 50 ms. k6 sizes
its workers from it, and a value below the real latency makes it skip requests. Before the smoke run,
use 100. `scenarios:verify` fails when the `p95Ms` goal is below `expectedLatencyMs`: every run would fail
that goal, so report the measured value and ask, as for a failed goal above.

Leave `memoryPerVuMi` out unless a run with at least 50 VUs per pod measured it: the backend then uses
its configured default. With fewer VUs the pod's base memory and the memory each request uses dominate
its peak, so dividing by the VUs overstates the cost and plans too many pods. Read the measured value from the
"Run pods" table on the run's report, or `memoryPerVuMi` in `podResults` of `GET /runs/{id}`, and take the
highest pod's.

## Smoke runs

Run a smoke only through `node scripts/skills/smoke-run.mjs`. Ask the user which environment, and
recommend `local` when `GET /environments` on the backend lists it: the platform is not deployed to
dev yet, and an unmerged scenario runs only on a backend and runner image built from its branch.
The script refuses every environment except `dev` and `local` and any environment marked production, runs each item at 1 request per second for
30 seconds through `POST /runs` (so every guard of the backend applies), waits for the end and
exits 0 only when the run passed.

The summary also lists `discovery`, what the probes of each item with a sampler found, and
`warnings`. A warning means discovery found fewer valid values than it aims for: the run can pass
while most of its load lands on misses. Show each warning to the user with its numbers, and find out
whether the target lacks data or the sampler draws badly (a wrong path, or a source that gives the
wrong IDs). Never loosen `classify` to count misses as valid. Name the warning in the report and
the PR.

The backend reads scenarios at startup, and pods run the runner image. So a scenario that is not
merged yet can be smoke-run only on a backend that runs this branch: locally, run
`sh scripts/dev-kind.sh` (it rebuilds the runner image) and restart the backend first. For a scenario in an
external repo, run `sh scripts/dev-kind.sh --repo <repo>` instead, put the lines it prints in the app config and
restart the backend. When the
smoke run cannot start, say exactly why in your report and in the PR ("smoke run not done: ...");
never call an unrun or failed smoke run a pass.

## Asking the user

Ask, and wait for the answer, when the spec leaves something open: a limit the spec lacks and
discovery cannot find (a required value with no constraint, for example),
which endpoints may write, how to clean up, which instance to generate from when instances run
different versions, or a goal that failed. Ask numbered questions with lettered options and your
recommendation. Do not ask about what the spec or the catalog already answers. Asking is the only
interactive step, so the skills can later run headless.

## Branch, commit and PR

- Before writing the first file, check that the working tree is clean (`git status --short` prints
  nothing; otherwise stop and ask), then create the skill's branch from the default branch:
  `git fetch origin` and `git switch -c <branch> origin/master`.
- Run each command on its own, not chained with `&&` or `;`: a chain is checked against the allowed
  commands as a whole and is refused.
- Stage only the files you wrote (`git add scenarios/<name> scenarios/_registry.js`), and commit with
  a Conventional Commits message, for example `feat: add scenarios for <api>`. Add no
  `Co-Authored-By` or other attribution trailer and no session link.
- Before `git push` and `gh pr create`, show the user the branch, the files and the PR text, and ask.
- The PR body: what the scenarios cover (endpoints, writes and how teardown cleans up), the goals,
  the evidence (`scenarios:verify` passed; smoke run `<id>` passed, or why it did not run), and any
  open question for a reviewer.
