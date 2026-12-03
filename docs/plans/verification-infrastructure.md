# Plan: discoverable verification infrastructure

Status: built. Written 2026-11-23 as a proposal; the plane (L0 to L4, journeys, probes, sealed cases, the gate) has since been built and used on real tickets. This file is the design and its progress notes; `docs/roadmap.md` has what is still open.

## Why

The factory's proof is strong (machine-run, commit-pinned, base against candidate, sealed cases) but its setup is
all hand-written, and it checks little beyond status codes and page text. P-Stack's `/create-verification-skill`
and `/maintain-verification-skill` are good at the opposite: an agent discovers how to launch, authenticate, seed
and observe a repo, writes that down as a feature map, and keeps it honest. This plan takes the discovery and the
upkeep from P-Stack and keeps the proof in the plane.

## Principles

1. **Discovery proposes, the plane proves.** An agent may write a verification profile. Only commands the plane
   runs itself count as evidence (existing rule). A profile is never trusted because an agent said it works.
2. **Data, not scripts.** Journeys and probes stay declarative (existing rule). Nothing generated runs script in
   the page or on the host.
3. **A human reviews every profile change.** Profiles decide what counts as proof, so a change to one is never
   autonomous, the same as CI config.
4. **Synthetic data only**, in the stack, the evidence, and anything uploaded to a PR.
5. **Browser media is evidence for the human key, not for the gate.**

## The pieces

### A. Verification profile (data, per repo)

`verification/profiles/<repo>/profile.yaml`: how to launch (command, readiness check that means usable, not just a
port answering), env (synthetic), seed, auth (a synthetic test user), isolation (ports, data dirs), teardown, and a
`doctor` check. Replaces the guesswork in `workspace/pilot-repo.service-map.yaml`.
`verification/profiles/<repo>/features/*.yaml`: one entry per feature: routes, how to reach it, journeys that
prove it, side-effect probes. `unmapped.txt`: routes needing no journey, each with a reason.

### B. API journeys and side-effect probes (new step kinds, still data)

- `request` step: method, path, headers, body; `expect`: status, JSON-path equals/contains/absent, header.
- `probe` step: names a read-only probe declared in the profile (a fixed SELECT against the synthetic database,
  or a file or log check). Journeys reference probes by name and never contain SQL. Probes are validated as
  read-only and run with a read-only role.
- Run by the journey runner against the booted stack on both base and candidate, so an API fix gets the same
  R2 grade (fails on base, passes on candidate) as a UI fix.
- Needs: a per-repo toolchain image (pilot-repo is Python; `docker/verify` is Node only).

### C. Route coverage gate

`routes_command` per repo (FastAPI: dump the app's routes; Next.js: list app-router pages). The plane runs it on
base and candidate. New route with no journey and no `unmapped` entry gives a flagged gate. A removed route with a
journey is flagged too. This is the earlier agent's `feature-map.mjs check`, run by the plane.

### D. Discovery: `factory discover <repo>`

An agent in the existing sandbox (read-only repo, no secrets, no network beyond the model proxy) interviews the
code the way P-Stack does: how to start, env vars, auth, database dependencies, endpoints, existing tests, specs,
how to tell an operation succeeded. It writes a proposed profile and feature files to a branch of the **factory**
repo and opens a PR. Before the PR is opened the plane runs the proposal itself on the base commit: launch, doctor,
one journey per mapped feature, capture evidence, tear down. A proposal that cannot launch from an empty data
directory is rejected, as P-Stack's step 4 requires, but here the plane does the running. Existing harnesses
(pytest, Playwright specs) are preferred over new ones.

### E. Maintenance: `factory maintain <repo>`

Manual first, scheduled later. Read-only agents, one per feature file, explain the feature from source and flag
doc drift with citations. The plane then runs every journey on the current default branch. Triage as in P-Stack:
wrong description gives a profile PR (human merges); a harness gap gives a profile PR; **real breakage gives a
ticket, never a profile edit**. A ticket that changes a route or behavior must touch its feature file, or the gate
flags it. Outcomes: clean, changed, blocked, as in P-Stack.

### F. Browser evidence, and where Proofshot fits

[ProofShot](https://github.com/belinwu/proofshot) is an open-source CLI that has an agent drive a real browser and
bundles video, screenshots, and console and server errors into a viewer, with a command that posts them to the PR.
It builds on the agent-browser tool. It is evidence for a person, not a pass or fail check, so it cannot be a gate:
the agent would be driving and judging its own work.

Decision: **do not make it a dependency yet.** Take its ideas and get them from the plane's own Playwright run:
- record video and a Playwright trace for each journey, not only screenshots;
- capture browser console errors and the stack's server errors as evidence, and flag an uncaught error during a
  passing journey;
- build a review bundle per PR and attach it for the human key. Synthetic data only, so nothing sensitive is
  uploaded.
- Spike (one day, after D works): run ProofShot against the booted stack for one pilot-repo feature and compare
  the review experience with the Playwright bundle. Adopt it only if the viewer and PR comment are clearly better.
  Unverified: two repos use the name (belinwu and AmElmo), and the README's comparisons are marketing.

### G. What OpenHands adds (researched 2026-11-23, secondhand sources)

Sources: the [OpenHands critic docs](https://docs.openhands.dev/openhands/usage/agent-canvas/critic), their
[critic and inference-time scaling post](https://www.openhands.dev/blog/sota-on-swe-bench-verified-with-inference-time-scaling-and-critic-model),
the [runtime architecture docs](https://docs.openhands.dev/usage/architecture/runtime) and the
[V1 architecture paper](https://arxiv.org/pdf/2511.03690v1). I did not read their code.

- **A trained critic scores agent trajectories** and is used to pick the best of several attempts and to stop early.
  Their reported gain is on SWE-bench-style tasks (best of 8 against random choice). For the factory this is a
  *selection and cost* tool, never a gate: a critic is probabilistic, and the plane's commit-pinned results stay the
  ground truth. Possible later use: generate N candidate patches, rank them with a cheap critic or the
  different-vendor reviewer, and spend the expensive L3 and L4 runs only on the top one or two. This needs the
  backtest first, so we can measure whether ranking actually saves cost without lowering the pass rate.
- **Agent and runtime are separate**, talking through a REST action server inside a sandbox, with actions and
  observations on an event stream. The factory already has the same shape (`AgentRunner` out, a patch back, an
  append-only event log). What it lacks is the agent's own trajectory: today only orchestrator events are kept.
  Keep each agent run's trajectory (tool calls and results) as an artifact next to the evidence. It is needed for
  review of failures, for the backtest's analysis, and for any critic trained or tuned later. It must be scrubbed
  like logs: no sealed content, synthetic data only.
- **V1 split the monolith into SDK packages** (agent, tools, workspace). No action for us; the `AgentRunner`
  boundary is the equivalent and stays.
- Not adopted: letting the agent run the project's tests interactively and trust the result. The agent can do this
  in its sandbox for speed, but only the plane's re-run counts.

New work item: step 10 below, trajectory capture. Selection among N candidates is a later experiment, gated on the
backtest.

## Order of work

| # | Work | Needs Docker | Output |
|---|---|---|---|
| 1 | Profile schema and loader (A), tests | no | schema, parse tests |
| 2 | Python toolchain image, per-repo image in service map | yes | pilot-repo reaches L0 and L1 (flagged on the red baseline) |
| 3 | `request` and `probe` steps (B), read-only probe validation | yes | selftest scenario: API fix with a broken side effect is caught |
| 4 | Route coverage gate (C) | yes | selftest scenario: new route without a journey is flagged |
| 5 | `factory discover` on pilot-repo's FastAPI backend (D) | yes | reviewed profile PR for the API |
| 6 | Playwright video, trace, console errors, review bundle (F) | yes | evidence in the PR for the dashboard |
| 7 | `factory discover` for the dashboard, then `factory maintain` (E) | yes | feature map for both surfaces |
| 8 | ProofShot spike (F) | yes | keep or drop |
| 9 | Baseline-red selftest scenario (open from the charter) | yes | covers the Docker path of the baseline re-run |
| 10 | Capture each agent run's trajectory as a scrubbed artifact | partly | failure review, backtest analysis, input for a later critic |

Steps 1 and the schema part of 3 and 4 can be built and unit-tested now. The rest needs Docker, which is running.

## New selftest scenarios (do not weaken to pass)

- baseline-red: a suite red on base is flagged, never passed, and an added failure still fails.
- api-side-effect: a fix returns the right response but writes the wrong row; only the probe catches it.
- route-no-journey: a change adds a route with no journey; the gate flags it.
- discovery-unlaunchable: a proposed profile that cannot start from an empty data directory is rejected.
- journey-console-error: a journey passes but the page throws; the gate flags it.

## Risks

- A generated profile can encode a wrong idea of "works", and every later proof then inherits it. Mitigation: human
  review, plus the sealed cases, which no profile can see.
- Probes touch the synthetic database. Mitigation: read-only role, fixed statements, validated at load.
- Discovery output can leak real values it finds in the repo. Mitigation: it runs on the clean snapshot, and the
  profile may only reference synthetic env values; `planeEnv` still refuses anything credential-shaped.
- Scope creep: the product-discovery idea Codex raised. This plan covers verification setup only.

## Decisions (owner, 2026-11-23)

1. Probes: SELECT probes against the synthetic database are allowed. Read-only role, one statement, validated at load.
2. Discovery output lives in the factory repo (`verification/profiles/<repo>/`), and each accepted profile gets an
   ADR in `docs/adr/` recording what was discovered and what a person approved.
3. ProofShot: run the spike (after discovery works on the API, step 8 below).

## Progress

- Step 1 done: `src/profile/` (schema, loader, probe screen, route matching), `test/profile.test.ts`.
- Step 2 done: `docker/python` toolchain image and per-repo `toolchain` in the service map. First real run of the plane on
  the pilot-repo snapshot: L0 passes, L1 is red on base and candidate (18 failed, 778 passed, 10 skipped) and the gate
  is flagged. The baseline check compares failing test ids, so a new failure in this red suite would be caught.
- Steps 3 and 4 partly done: `request` and `probe` step kinds, route coverage flags, unit-tested. Not done: the plane
  does not yet pass a profile's probes to the stack or create the read-only database role, and the route check has
  not run against a real profile.
- Backend stack for pilot-repo runs (2026-11-24): `pilot-api` service in `stack/compose.yaml` (profile `pilot-repo`), synthetic
  seed in `stack/seed/pilot-repo/` (schema from the app, the repo's own 20 SQLite migrations, then invented rows), six API
  journeys in `verification/journeys/l3-pilot-repo/`. The plane reaches L3 and L4 on it; the gate is flagged only for the red
  L1 baseline and for sealed cases that do not exist yet. Changes that came out of it: a level that is red only because the base
  is red no longer hides the levels above it; repos can name their own full-stack profile (`stack.l4`); journey failure text is
  written to the stack log (not for sealed cases); journey targets may contain hyphens.
- Found by the run: on a database built from the repo's own schema and migrations, `GET /widgets` returns 500 because it
  sorts on `score_amount`, which nothing in the repo creates. Production must have been changed by hand. Needs a ticket
  for the factory to fix, and a regression journey once fixed. Not patched here.
- Still open for the backend: the dashboard (frontend) service, probes through the plane, sealed cases for pilot-repo.
- Gap found by the owner (2026-11-24): the journeys passed while the widgets list page showed "Data load error / No widgets
  found". The list calls `GET /widgets`, which returns 500 on this stack (missing column `score_amount`, see above). The
  widget detail page works with the synthetic row, and the overview shows the count (3) but no names. A journey now covers the
  detail page. A list-page journey is deliberately not added until the stack runs the backend on Postgres (the engine prod uses,
  where that column probably exists); adding it now would only encode the SQLite stack's schema gap. Every dashboard page that
  shows data needs a journey that asserts a seeded value appears.
- Postgres is the real target (owner, 2026-11-24): prod reads a hosted Postgres; SQLite is legacy and is kept at most as a cheap test
  profile, never as proof of prod behavior. With the owner's approval a read-only `pg_dump --schema-only` (Postgres 18 client) and
  five widget rows were taken from the hosted database into `.factory/pg-copy/` (git-ignored, local only, never committed or put in evidence).
  Result: the hosted database's `widgets` has all 91 columns including `score_amount` and `published`. On a throwaway Postgres
  built from that schema, the dashboard list page shows the five widgets and the detail page works, so the list-page 500
  was the SQLite stack plus a repo that cannot build its own schema, not a prod code bug. The repo has no migration that
  creates the prod schema (CI's Postgres job never loads `schema_postgresql.sql`; the hot-query bootstrap fails on a missing
  `published` column). Next: commit the schema-only dump as a stack fixture, seed synthetic rows onto it, and make Postgres the
  stack profile. The five real rows must not go into the stack or its evidence.
- Evidence files and sealed cases per stack (2026-11-24): a run now saves `evidence.md`, `evidence.json` and a picture after every browser
  step (named by action and field). The report says which levels passed above a red one. Sealed cases belong to a stack
  (`stack.l4.sealed`); before this, the orders demo's sealed cases were being run against pilot-repo's stack. pilot-repo has none yet
  (`sealed/pilot-repo/`), so its gate stays flagged for that. Still missing: video and Playwright trace, a PR bundle, a flag for
  console errors seen during a passing journey, probes through the plane.

### Progress: captures and review bundle
- Browser journeys that are not sealed now record a video (`.webm`) and a Playwright trace (`.trace.zip`) per journey, saved beside the pictures.
- Each verify run also writes `review.html` (gate, reasons, pictures and video per journey, relative links) and `review-bundle.zip` (evidence only, no stack logs).
- Not done: attaching the bundle to a GitHub PR (the API has no file upload for PRs; needs a place to host it).
- Console errors and failed requests seen during a passing journey now add a `browser-errors-seen` flag (gate flagged). Calls to outside hosts (analytics) fail by design on the isolated network, so they are listed in the check note and not flagged. The first pilot-repo run found one: the dashboard loads `www.googletagmanager.com/gtag/js`.

### Progress: first real profile, and `factory discover`
- `verification/profiles/pilot-repo/` exists: profile, 4 features (health and auth, dashboard login, widget detail, widgets list) and `unmapped.txt` for the other 130 routes (107 API routes from the app's OpenAPI document, 37 dashboard pages). The plane reads the route list on base and candidate and flags a new or removed route: route coverage now runs on a real profile.
- FastAPI 0.165 wraps included routers, so `app.routes` shows only 4 routes; the routes command reads `app.openapi()['paths']` instead.
- `factory discover <repo>`: a read-only agent proposes `profile.yaml`, features, `unmapped.txt` and journeys as one `proposal.json`. Only fixed file names are accepted. The proposal is loaded with the real profile loader, and its route lists are compared with the routes the app prints on the real commit, in the verification container. Nothing is installed automatically; a person copies the accepted folder in.
- Not run against a real model yet: needs `ANTHROPIC_API_KEY` and the agent image. Covered by 3 tests with the fake runner (rejection paths only; the routes comparison is exercised by the plane run above).
- First discovery run (2026-11-24), with a Claude Code subagent standing in for the sandboxed agent (no API key was available), reading source only and not shown the hand-written profile. Result: proposal rejected once, for naming the repo after its folder (`pilot-repo-clean`); the brief now states the repo name. With that one field corrected it was accepted: its route lists matched all 144 routes the app prints. Its 12 journeys were then run on the real stack: 10 passed, 2 failed, and both failures were mistakes in the proposal, not app bugs. One asserted the word "Dashboard" was absent after a bad password, but the login page's own subtitle says "dashboard". The other assumed the Settings link works for a new user, but a first-run admin is sent to an onboarding page ("Set Up Your Service Profile"). Lesson: the route check proves the lists, only running the journeys proves the journeys, so a discovered proposal must run on base before a person sees it. `discover` now does that run itself: after the route check it builds the stack image at the base commit, boots the profile, runs every proposed journey with pictures, and rejects the proposal if any fail (re-run on the same proposal: REJECTED, 10 of 12 passed, the same two failures). Not yet done: a run through the real Docker runner (needs an API key).
- Sealed cases for pilot-repo written (`sealed/pilot-repo/001-008`, from the owner's list: score shown, no data without a token, overview total equals company count, wrong password gives no session, outreach/billing/pipeline access). Each was first run as an ordinary journey so a failure would show its message; all 8 passed on the base commit. Negative control: with two of them deliberately wrong, the gate went to **fail** and reported only "6 of 8 passed; failed: #4, #5". Requests cancelled by navigation (`ERR_ABORTED`) are no longer reported as browser errors.
- Probes now run through the plane: it collects every repo profile's probes into one file for the journey container; the pilot-repo stack has a `probe_ro` role (SELECT only, read-only sessions) and a probe step connects with it. First use: journey 005 (database row count equals what the API reports). Trying to build a write-then-probe journey found a real bug (`DELETE /widgets/{id}` fails on Postgres, boolean `active` set to 0), now in `docs/pilot/pilot-repo-tickets.md`; its journey is held back in `docs/pilot/held-back-journeys/` so it does not keep L3 red.
- `factory maintain <repo>` (manual): reads the repo's routes and runs every L3 journey (probes included) on the current default branch, then sorts the result: **clean**, **changed** (new routes with no feature or unmapped line, or feature routes that are gone: a proposed `unmapped.txt` is written, profiles are never edited), or **blocked** (journeys fail or the stack cannot run: one draft ticket per failing journey in `tickets/`, never sent). Checked three ways on pilot-repo: clean (5 of 5 journeys, no drift); a throwaway clone with a new page added (CHANGED, `/zzz` found and proposed); the same clone with `/health/db` deliberately off by one (BLOCKED, 2 journeys fail, 2 draft tickets). Deliberately no model step yet: whether a failing journey means the app broke or the journey is wrong still needs a person or a read-only agent. `discover` and `maintain` share `src/verify/standalone.ts`.

### Spike result: ProofShot (2026-11-25)
Ran `proofshot@1.6.0` (AmElmo, MIT, on `agent-browser@0.44.0` from Vercel) in a throwaway container on the stack network, one feature (sign in, open the widgets list), scripted by hand since no model was available to drive it. Pinned versions, no host install.
- **Worked:** video (7 s, dead time trimmed), 3 screenshots, `viewer.html` with a timeline, `SUMMARY.md`, a log of every action. The widgets list showed all three synthetic companies.
- **Friction:** `agent-browser install` has no Linux ARM64 Chrome, so it needed the system Chromium plus env variables; `start --url` left the browser on `about:blank`, so the page was opened by hand; `stop` only worked with the default output folder; the Secure session cookie needed a localhost port forwarder.
- **Gaps against the plane's own bundle:** it asserts nothing (an agent drives it, so it is evidence, not a check); "Server errors: 0" is vacuous with an external server (it reads logs only when it starts the app with `--run`); it reported 0 console errors where the plane's runner saw the blocked analytics call; it records no HTTP status codes; its action log and viewer contain every typed value (the synthetic password appeared in plain text, so a real credential would leak); `proofshot pr` publishes artifacts to a repo branch, which is outward-facing; its token cost figure is an estimate.
- **Decision: do not adopt.** The plane's Playwright bundle already gives video, trace, per-step pictures, HTTP and console errors, and runs deterministically with assertions. One idea worth taking later: a timeline that labels each step in `review.html`. Revisit only if a person finds `review.html` hard to review.

### Progress: workspaces (2026-11-25)
The engine and a project group's files are now separate. `--workspace <dir>` (or `FACTORY_WORKSPACE`) names the folder holding the service map, config, `verification/{profiles,journeys}`, `sealed/`, `stack/` (compose merged over the engine's base, dockerfiles, seed) and state. Paths in this document that say `verification/...`, `sealed/...` or `stack/...` mean "inside the workspace". The built-in demo workspace is `fixtures/workspace`; `factory selftest` always uses it. `factory init-workspace <dir>` creates an empty one. The pilot moved to its own workspace folder and gives the same results as before (L3/L4 pass, sealed 8 of 8, maintain CLEAN). A test fails if the engine repo ever tracks a file with "pilot-repo" in its name.

### First end-to-end run (2026-11-25), without an API key
The real orchestrator and plane ran a real pilot-repo bug (PILOT-1..3: deactivating a widget fails on Postgres) with a Claude Code session acting as the agents through a new `--runner handoff:<dir>` runner (it writes each agent's brief and a clone of the repo to a folder and waits for a `DONE` file). Not sandboxed, so it does not test the sandbox's isolation, and the coder could not run pytest (nothing installed, nothing allowed to be). The reviewer was the same model family as the coder.
- **Run 1 (PILOT-1): gate FAILED, correctly, and it exposed four factory defects.** (1) The investigator brief never said an HTTP step may carry `method`, `headers` and `body`, so the planner wrote a useless repro (`GET /health`). (2) A repro naming a service that does not exist (`pilot-repo`) was run, failed, and was graded **R2** ("reproduced on base"): a false grade. The runner now treats an unknown target as an errored journey, and the plan is rejected before any coding if its repro names a target the service map does not list (new per-repo `targets:`). (3) The repair feedback blamed the coder for L1 failures that also fail on the base commit; it now says they are not caused by the change. (4) Sealed cases ran after a repro that may change data; sealed now runs first.
- **Run 3 (PILOT-3), same bug after the fixes: PR opened, gate flagged.** Repro `DELETE /widgets/3` with the ticket's synthetic admin token fails on base and passes on the candidate (a genuine R2); L3 and L4 pass; sealed 8 of 8; the only flag is the L1 baseline (16 failing tests that also fail on base). The reviewer approved with that caveat. The fix is one line in `CompanyRepository.deactivate`; the `published` writes use the same integer-parameter pattern and were left alone because their Postgres type is unverified.
- **Not shown:** that the real Docker runner and its briefs behave the same; that agents in a sandbox with no pytest can do this at all; any metering of cost.
