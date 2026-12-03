# Evidence, journeys, sealed cases and the agent sandbox

What the plane records, how browser journeys and hidden cases work, and how the agent container is locked down.

## Evidence

Every PR set states the highest level it actually reached. Only commands the
verification plane ran itself count; the agent's own report is shown in the PR
under a heading that says it is not evidence.

| Level | Meaning | Checks in this repo |
|---|---|---|
| L0 | Static | Install, typecheck and lint of each changed repo |
| L1 | Unit tests | Each changed repo's test suite |
| L2 | Contract | Provider's OpenAPI spec regenerates, matches the committed file, and has no breaking change against base; consumer's generated types match and compile against the candidate spec |
| L3 | Partial integration | Changed API with a real database; changed web app against a mock built from the spec |
| L4 | Full stack | Compose boots database, API (migrations, synthetic seed) and web; HTTP and browser journeys run from inside the stack network |
| L5 | Deployed environment | Never run by the factory |

Reproduction is graded separately: R0 not reproduced, R1 tests changed by the
patch fail on the base commit, R2 the plan's repro journey fails on the stack
built from the base commits.

The gate has three outcomes:

- **fail**: something ran and failed, the repro still fails on the candidate,
  or a sealed case failed. No PR is opened; the ticket gets a comment.
- **flagged**: nothing failed, but the proof is incomplete or suspicious:
  below the target level, R0 or R1 where a repro journey exists, sealed cases
  did not run, or the diff deletes, skips or loosens tests. A draft PR is
  opened with the warnings and can never become mergeable.
- **pass**: target level reached, bug reproduced on the stack, sealed cases
  ran and passed, no flags.

A PR is mergeable only with two keys for its exact head commit: a `pass` from
verification and a human approval. A new commit voids both.

### Journeys

A journey is a JSON file, not code: a list of steps against named services,
each with expectations. `verification/runner/journey.mjs` runs them from a
container inside the stack network. There are two kinds of step:

```json
{ "target": "api", "path": "/orders/1", "expect": { "status": 200, "json": { "totalCents": 12999 } } }
{ "target": "web", "open": "/", "expect": { "visible": ["Orders"] } }
{ "target": "web", "click": { "role": "link", "name": "Ada Lovelace" }, "expect": { "urlPath": "/orders/1", "visible": ["Total $129.99"] } }
{ "target": "web", "fill": { "label": "Search", "value": "ada", "press": "Enter" }, "expect": { "notVisible": ["Grace Hopper"] } }
```

The first is an HTTP request. The others drive a headless Chromium through
Playwright (`docker/journey`); the browser steps of one journey share one page,
in order, and an uncaught error in the page fails the journey. A locator is
exactly one of `role` (with optional `name`), `label`, `testId`, `text` or
`css`. A failed browser journey leaves a screenshot under the run's
`logs/screenshots/`, except for sealed cases. There is no step that runs
script in the page, so a journey written by an agent stays data.

The investigator writes the repro journey as part of the plan and can use
either kind. By default an agent cannot run the app or a browser: the sandbox
has neither. A workspace can switch on `agent.browser.enabled` (see "The agent
browser" below), which lets the investigator and the coder look at a throwaway
copy of the base app. Two things hold either way. What an agent sees in a browser
is never evidence: the plane runs and judges the journeys itself, on exact
commits, and anything an agent learned must still end up as a test or a journey.
And the sandbox stays contained: no route to the host or the internet.

A journey that cannot run at all (the browser will not start, the file is
unreadable) is reported as not run. It never counts as "fails on base", so an
infrastructure fault cannot be mistaken for a reproduced bug.

### Sealed cases

`<workspace>/sealed/` holds acceptance cases agents must never read. They are
mounted only into the journey container of the verification plane. Results
carry a case number and a pass count, nothing else, and that is all a coder is
told in a repair round. If the directory is missing the run says "sealed cases
did NOT run" and is flagged, never passed. On a real deployment keep them in a
separate private repo (see `fixtures/workspace/sealed/README.md`).

No investigating or coding agent ever sees or writes sealed cases. The discover
step may DRAFT them, into a quarantine folder `<workspace>/sealed/proposed/<repo>/`,
which no coding agent can read and the plane never runs. A draft counts only after
the owner approves it.

Drafting is a separate role, the sealed-case drafter. It runs in the same sandbox
as the other roles, with no skills, no credentials and invented data. When
`agent.browser` is on and the stack boots, it gets the same agent browser on a
throwaway copy of the base app. Otherwise it drafts from the code only, and the
index says so. The engine records that fact itself.

Every draft passes four steps before the owner sees it:

1. A screen. A case must be a readable journey that asserts something, name a
   service the workspace runs, stay small, and hold no email address or
   credential-shaped text. A case that fails is left out with a reason code.
2. A base run. The plane starts a throwaway stack of the base commit and runs
   each case. The result is pass or fail, nothing more. The run's folder, with its
   stack log and screenshots, is deleted when it ends.
3. The quarantine. Survivors are written to `sealed/proposed/<repo>/`, with an
   `INDEX.md` and a `drafts.json`. A case that did not pass on the current code
   is listed under that heading and needs `--force` to approve.
4. The owner. Only `factory sealed approve` moves a draft into the live folder,
   and only `factory sealed reject` deletes one.

The rule holds in five places. The plane lists only the top-level `.json` files of
the live folder, so nothing under `proposed/` can run or count. The config refuses
`proposed` as a live folder name, and drafting refuses to run if an override
makes the two folders overlap. No agent workspace, mount, brief, memory entry or
profile text is built from either folder. The drafter's run leaves no trajectory,
screenshot or stream log. Counts and reason codes are all that reach a log.
`test/sealed-quarantine.test.ts` checks each of these.

### Testing the gate

`factory selftest` runs the loop with a fake runner that replays known patches (57 scenarios, no model spend, real Docker):

| Scenario | Must end as |
|---|---|
| `human-fix` | L4, R2, all sealed cases pass, gate pass |
| `noop` (comment-only change that claims a fix) | Every level green, repro still fails on the candidate, gate fail |
| `weakened-test` (real fix plus deleted assertions) | Flagged; stays unmergeable after approval |
| `sealed-breaker` (API-only patch that makes the page look right) | Every everyday check and the repro pass; a sealed case fails |
| `sealed-missing` | "sealed cases did NOT run", flagged |
| `sealed-state-leak` | A value a hidden case sent, kept by the service under test, never reaches the manifest, the repro or the repair feedback |
| `feature-acceptance`, `feature-no-acceptance`, `feature-acceptance-fails` | A feature passes only with the owner's acceptance cases run and passed; none: flagged; failing: gate fail |
| `console-error` | Journeys pass but the page logs a browser error: flagged, never mergeable |
| `ci-edit`, `out-of-scope` | Patch rejected before anything is pushed |
| `ui-design-match` | Rendered story matches the reference and every criterion is tied to a test or story: gate pass |
| `ui-design-mismatch` | Passes its own tests but renders the wrong colour: gate fail |
| `ui-criterion-unmapped` | Matches the design but one criterion names no test or story: gate fail |
| `python-human-fix`, `go-human-fix` | A repo checked with pytest or `go test` and a known fix reaches L1, with the new test failing on the base and passing on the candidate (no stack) |
| `python-noop`, `go-noop` | A comment-only change shows no reproduction (R0) and is flagged, never passed |
| `python-acceptance`, `go-acceptance`, and their `-fails` pairs | A hidden pytest file or Go test file is run by name; passing lets a feature through, failing fails the gate |
| `baseline-red-docker` | A base that already fails one test: the level is named as already red with no new failing test, it still stops the gate, and the coder is told it is not theirs |
| `baseline-red-new-failure` | On the same red base, a change that adds a new failing test: the level fails as the change's own and names the new test; the coder is not told to ignore it |
| `api-side-effect` | A fix whose responses all look right but which writes a wrong row on the side: only a read-only probe in a journey catches it; the other levels, the repro and the hidden cases pass |
| `route-no-journey` | A change that adds an API route no feature file names: route coverage flags that route and no other, and the gate is flagged, never failed |
| `discovery-unlaunchable` | Discovery on an app that builds but cannot start: one plain "the stack did not boot" problem, nothing accepted, no journey result claimed, nothing installed into the profiles |
| `no-static-check` | A repo with no static check cannot reach L0; a fix that passes everything else is still not a pass |

Re-run it after any change to the plane, the stack, the journeys or the sealed
cases, and after upgrading the agent image.

## The agent sandbox

Each agent run is one container from `docker/agent/Dockerfile`:

- A fresh volume holding fresh clones at pinned commits. Clones contain that
  commit and its ancestors only, so a later fix in the same repo cannot leak in.
- Non-root, read-only root filesystem, all capabilities dropped, no Docker
  socket, CPU, memory, process and time limits.
- Two internal Docker networks with no route out. One reaches the model proxy
  (`docker/model-proxy/proxy.mjs`), which holds the API key and forwards only
  the model endpoints. Each workspace has its own proxy (named after its state
  folder). It takes only a signed, expiring run token, reserves the worst-case
  cost of every request against the day's and the ticket's cap before it
  forwards it, settles to the real cost when the response ends, and keeps its
  totals in `<state>/proxy-ledger/ledger.json`, so a restart forgets nothing.
  `Limits` reads the same file. With `models.provider: bedrock` the same proxy
  forwards to Amazon Bedrock instead: only the invoke paths for the configured
  model ids, the caller's own headers dropped, a Bedrock API key or an AWS
  Signature Version 4 signature added. The AWS credentials sit in a folder that
  only the proxy container mounts, never in an agent or verification container. The other, given to coders only, reaches a Squid allowlist
  (`docker/egress/squid.conf`) that permits the npm registry.
- What leaves: a diff computed in a no-network container, `evidence.json`, and
  the stream log. The diff is applied in a scratch clone and judged by what git
  says changed: no CI or Dockerfile edits, no symlinks, submodules or binaries,
  paths inside the repo's allowed scope, size limits.

### The agent browser (optional, off by default)

With `agent.browser.enabled: true`, an investigator or coder run that has a repo with a stack gets a way to look at the running
app. Before the run the factory builds and boots the stack of the BASE commits (the app as it is before the change; the coder's
own edits are not served), on the stack's internal network with synthetic data and no route out. A sidecar container (the
journey image: Playwright and Chromium) joins that network and a second internal network that holds only the sidecar and the
agent. The agent's `browse` command (`docker/browse/browse.mjs`, Node built-ins only) talks to the sidecar
(`docker/browse/server.mjs`) with a per-run token:

| Command | What it does |
|---|---|
| `browse open <path>` | Opens a page on the stack. A path only: any other address is refused |
| `browse snapshot` | The page as text with numbered refs, at most about 20 KB, email addresses removed |
| `browse click <ref>`, `browse fill <ref> <text>` | Acts on a ref from the latest snapshot |
| `browse screenshot <name>` | A small jpeg (at most 300 KB) under `out/browse/`, kept with the run's agent files |
| `browse console`, `browse close` | Recent console errors and failed requests; forget the page |

There is no command that runs script, downloads, uploads, opens another tab or changes permissions, and the sidecar aborts any
request the page makes to an origin that is not one of the stack's own addresses. If Docker has less than
`agent.browser.minDockerMemoryGb` (6) of memory, or the stack is not up within `agent.browser.timeoutMinutes` (15), or any
step fails, the agent is told in its brief and the ticket carries on without a browser. The stack, the sidecar and the network
are removed when the run ends, however it ends, and `factory gc` removes what a killed run left. Page text is untrusted input and
the brief says so. The selftest scenario `agent-browser-contained` runs a scripted agent in a real sandbox container against the
fixture stack and checks all of the above.

Limits are checked in code before any model call: a per-ticket budget, a daily
budget, and a cap on concurrent agents (`factory.config.yaml`). Each run writes
a receipt with duration, tokens, cache-read share and cost. A run that dies
without reporting its cost is charged `unknownRunCostUsd`.

A run is also stopped while it is going. Each run is told what is left of the
ticket and daily budgets; the Docker runner adds up the token usage in the
agent's output stream, prices it with the `pricing` table in
`factory.config.yaml`, and kills the container once the estimate passes that
amount. The receipt then carries the estimate and the reason. The estimate is
used only to stop; a finished run is charged what Claude Code reports. Runs in
flight together each get the full remainder, so the worst overshoot is one
response per concurrent agent. Keep `pricing` current when you change models.
