# Glossary

Terms used in this repo, in plain words. Terms are grouped by topic; within a group, the order follows how a ticket
flows through the factory.

## The big picture

**Factory** — The whole system: it takes a ticket and produces a verified change, on repos the owner controls, on one
machine, using Docker. It is an engine plus one or more workspaces.

**Engine** — This repo. The code, Docker images, journey runner and demo. It contains no project's own files, so it can
be shared.

**Workspace** — A separate folder (ideally its own private repo) holding everything about one group of projects: settings,
service map, verification profiles and journeys, sealed cases, stack additions and state. Chosen with `--workspace <dir>`
or `FACTORY_WORKSPACE`. Created with `factory init-workspace`.

**Demo workspace** — The built-in workspace at `fixtures/workspace`: two tiny services (orders API and web) used by the
selftest and by `factory run BUG-1`.

**Charter** — The project rules in `AGENTS.md`: autonomy only up to a merge into the integration branch;
never autonomous: production deploys, database migrations, deleting data outside the diff, force-push, secrets, CI or
deploy config, dependency changes.

**North Star** — The long-term goal in `docs/roadmap.md`: a deployed, long-lived agent that researches and fixes issues,
builds features, runs migrations, resolves vulnerabilities and creates components, with the owner reviewing every PR.

**Autonomy level** — How far the factory may go on one kind of work without a person: 0 research, 1 on request, 2 on its
own initiative, 3 campaign. Proposed in `docs/proposals/0002-autonomy-levels.md`; not yet accepted.

**P-Stack** — The existing approach this was inspired by: an agent learns how to run and observe a project and keeps that
as a reviewed profile. The factory keeps the same idea but lets the verification plane, not the agent, run the checks.

**Pilot** — The first real project the factory is being proved on. It is named only in [pilots.md](pilots.md).

## The loop

**Ticket** — A unit of work (a bug, feature or chore) with an id like `BUG-1`. Read from a tracker.

**Tracker** — Where tickets come from. `file` (local JSON stand-in) or `jira`.

**Code host** — Where branches and pull requests live. `local` (stand-in) or `github`.

**Orchestrator** — The program that drives one ticket through the steps. It holds no model reasoning of its own; it only
calls agents and the plane.

**Event log** — The append-only record (SQLite) of everything the orchestrator did. State is rebuilt from it, which is how
`resume` works after a crash. Each step has a unique key, so a repeated step does nothing. Evidence files and patch blobs are
recorded with a sha256 that is checked on every read; a missing or changed file stops the run. `factory trace <TICKET>` prints
it as a timeline.

**Agent** — A model run (`claude -p`) inside a sandbox container. Three roles: investigator (writes the plan), coder
(writes a patch), reviewer (reads the diff and evidence). A fourth, discoverer, proposes verification profiles.

**Agent runner** — The only way the orchestrator reaches a model. Real one: the Docker runner. Test one: the fake runner,
which replays canned output. A third, the **handoff runner** (`--runner handoff:<dir>`), writes the brief to a folder and waits
for a person or another Claude session to do the agent's job there; it was used before the Docker runner had run with a real model.

**Plan** — The investigator's output: root cause, which repos change, per-repo tasks and criteria, what "done" means, and
for a bug a repro journey.

**Patch** — The coder's only output: a diff. Untrusted until validated.

**Sandbox** — The throwaway container an agent runs in. No secrets, no network except the model proxy (and a package
registry for coders), read-only copies of the repos. With `agent.browser` on, also a `browse` command that reaches a browser on a throwaway copy of the base app and nothing else.

**Model proxy / egress proxy** — The two small proxies that are the sandbox's only ways out: one to the model API, one to
allowed package registries (npm and PyPI). The model proxy holds the real API key; an agent holds only a **run token**.

**Run token** — A signed, expiring token for one ticket's agent runs. The model proxy refuses a request without a valid one and
enforces the per-ticket spend cap against it. The agent never sees the real key.

**Spend reservation** — Before the model proxy forwards a request it reserves the worst case (estimated input plus `max_tokens`
at the output price) against the daily and the per-ticket cap in one step, then settles to the tokens in the response. A failed
call releases the reservation; an abandoned one is charged in full. The ledger is kept in `<state>/proxy-ledger/` so a restart
does not forget what was spent.

**Budget** — Limits on spend per ticket and per day, checked in code before every model call. A run is stopped mid-way if
its estimated cost passes what is left.

**Receipt** — The record of one agent run: model, turns, tokens, cost, whether the prompt cache worked.

**Playbook** — A short reviewed procedure for one kind of work. Active ones are loaded into the agent's brief: `bug-fix`
(the default for a bug), `feature` (the default for a feature), `refactoring` (the default for a chore), `ui-feature` (label `ui`),
`dependency-bump` (label `security-bump`), `perf-issue`, `primitive-map`, `investigation` and `multi-phase-plan`. `figure-it-out` is active: when no playbook fits, the investigator writes its own procedure for the ticket. Reference-only
ones describe work the factory cannot run yet: `hillclimb`, `visual-parity`, `teach`. The engine ships defaults in
`playbooks/`; a workspace can add or replace them. Chosen by the ticket's `playbook:<name>` label, else by the investigator from an index of them (setting `agent.playbookChoice`), else by the ticket's kind. A `reference`
playbook is declined by the investigator with a `needs-info` question. Adapted from P-Stack's playbooks. `factory playbooks` lists them.

**Skill** — An Agent Skills folder (`SKILL.md` plus markdown it links to) offered to the investigator and the coder when
`agent.skills.enabled` is on, read-only at `/workspace/.claude/skills`. Instructions only: no scripts, no executables. The reviewer is
given none. A skill is guidance, never authority: the brief and the ticket's playbook come first. Sources: generated from the briefs and
the playbooks (including the `factory-playbooks` router), vendored from pstack and Matt Pocock's skills (pinned by hash in
`skills/skills.lock.json`), and the workspace's own. `factory skills` lists them. See `skills/README.md`.

**Memory** — What the factory keeps about a workspace: **outcomes** (one record per finished ticket, written by the engine),
**trajectories** (each agent run's brief and output files with secret-shaped text removed), and **notes** (lessons a person
wrote, in `<workspace>/memory/<repo>.md`, reviewed in git). Agents read a short summary in their brief, as information, and
cannot write to it. `factory memory` shows it; `factory remember <repo> <text>` adds a note. A note may carry an owner and an
`[expires DATE]`; an expired note stops reaching agents and `factory memory prune` moves it out. Agents also read a **repo knowledge**
file (`<repo>.knowledge.md`, from `factory knowledge`): setup, layout, protected paths, how tickets ended and which gate failures
recur, built from facts without a model. The earlier tickets in a brief are the ones most like the new ticket (words and files in
common), not just the latest. `factory backup` and `factory restore` save and put back the memory, the event log and the queue.

**Alerts, health and webhook** — `service.alerts` names where the factory tells the owner something needs a person (a job failed for good, the daily budget is nearly used, a tick threw, lessons were proposed). `factory health` checks the service's status file from outside and can alert. `service.webhook` is a signed receiver: `/alert` files an alert into the inbox (it still waits for approval) and `/jira` makes the service poll the backlog now. Secrets for all of these come from the environment or the macOS keychain (`factory secrets`).

**Proposed lessons (`factory learn`)** — The owner's reviews and comments on the factory's own PRs (from people the code host trusts, never the PR's author), quoted into `<workspace>/memory/proposed/<repo>.md`, plus a line for any PR closed without merging. Agents never read this folder. The owner turns a line into a rule with `factory remember`, which is the only way it reaches a brief. The factory does not summarise or guess rules itself.

**Service (`factory serve`)** — A long-running process that works through each workspace's queue: it runs queued tickets,
re-queues waiting ones when the owner answers, adds scheduled jobs when they are due, and writes `<state>/service.json` for
monitoring. Several workspaces can be served at once (repeat `--workspace`); each keeps its own queue, log and budget.

**Queue** — `<state>/queue.db`. Jobs are `ticket` or `maintain`. A job the factory files for itself (a `maintain` finding)
starts as `pending-approval` and runs only after `factory queue approve <id>`. Repeats are dropped while an equal job is
active, and self-made tickets are limited per day (`service.selfMadeMaxPerDay`).

**Halt (kill switch)** — A `HALT` file in a workspace's state folder, or in the factory home (`~/.factory`) for every
workspace. `factory halt` / `factory unhalt`. No new job starts; a running ticket stops at its next checkpoint and goes back
in the queue.

**Ask-and-wait** — A `needs-info` ticket becomes a `waiting` job. `factory answer <ticket> <text>` (or a new Jira comment)
re-queues it; the ticket is planned again as a new revision, with the answers added to its text and fresh base commits. No
answer within `service.waitingTimeoutHours` closes it.

**Campaign** — A multi-step change (migration, rollout) run as a series of ordinary
tickets, one per step, with the owner's checkpoint between steps. An investigator following the `multi-phase-plan` playbook
proposes it as a draft; the owner approves it (`factory campaign approve`), and each step's pull request is merged and accepted
(`factory campaign advance`) before the next starts. **Invariants** are commands that must keep holding (checked before the
campaign starts and before each step is accepted); **done checks** exit 0 only when the whole campaign is finished. An
**irreversible step** (a data migration, a deploy) is never run by the factory: the campaign pauses until a person does it and
runs `factory campaign done-by-hand`.

**Rehearsal** — Running the repo's own `commands.rehearse` for a campaign step marked `rehearse: true`, on a fresh copy of the
default branch with the synthetic seed, in a container taken off the network after the install. The command is the owner's
(it applies the migration to the seed and checks the result); the factory runs it and records exit status and the last lines,
scrubbed. An irreversible step must be marked for rehearsal (the plan is refused otherwise), is rehearsed before a person is
asked to do it, and cannot be marked `done-by-hand` until a rehearsal has passed.

**`migration` playbook** — How an investigator plans a code migration (a rename, an API move, a library swap, a codemod
upgrade) as a campaign: every step independently revertible, a codemod preferred to free editing, an invariant list between
steps, a done check that counts what remains of the old thing, and every data, schema or production step left to a person.

**`component` playbook** — How agents build a new component from the owner's spec (`factory component new`): the interface is the
contract, no new dependency, a story and a test for a UI component, no CI or stack, and the profile entry left to a person.

**Dependency bump (`security-bump`)** — A ticket label for a security fix. Refused unless `security.dependencyBumps.enabled`.
Its patch may change dependency manifests and lock files only; the plane scans base and candidate for known vulnerabilities
with the ecosystem's audit tool and fails a bump that fixes nothing, misses a named `advisory:<id>`, or adds a new
vulnerability. Off by default.

**Triggers** — Ways the factory starts work itself (`service.triggers`): `vulnerability` (scan on a schedule, file bump tickets),
`inbox` (alert files dropped in `<workspace>/inbox/`), `backlog` (tickets a person labelled `factory-ready`). Everything filed
for itself waits for `factory queue approve`, is deduplicated and limited per day, and has external text reduced to plain
quoted fields. `backlog` runs at once because a person added the label.

**Component spec** — The owner's description of a new component: purpose, interface, structure and acceptance tests
(`factory component new <spec.yaml>`). The factory makes an empty repo, adds it to the workspace and files one feature ticket;
the owner's tests become a hidden **acceptance overlay** that the plane lays over the candidate and runs.

**Needs-info** — An outcome where the investigator cannot proceed without a fact only a person has. Nothing is coded, no PR
opens, and the question is posted to the ticket.

**Repair round** — When verification fails, the failure is fed back to the coder for another attempt, a configured number
of times.

**Protected paths** — Files an agent may never change (CI config, deploy files, secrets, migrations, lint and test
config). A patch touching one is rejected before anything is pushed.

**Script edit** — A change to only the `scripts` block of a `package.json`, which an agent may make (`patch.allowScriptEdits`, on by default) even though `package.json` is a dependency file. Refused: any other field in the file, any lock file, install, publish and pack hooks (`postinstall`, `prepare`, `prepublishOnly` and the like), and a script body that fetches from the network, pipes into a shell or runs an unpinned package (`npx`, `pnpm dlx`).

**PR set** — The pull requests for one ticket across repos. They merge all or none, in dependency order. The description is only
a set when there is more than one PR.

**PR description** — Written for a reader first, in this order: a one-line **verdict** (merge-ready, needs your eye, failed), **what
this does** and the files changed, **Result** (five bullets at most), **Evidence** (never empty: a picture and a recording for a change a person can see, else the proof that fits),
**How to check it yourself** (numbered steps; `verifySteps` from the coder or investigator, then what the engine knows), and **Needs your eye** (five bullets at most; every requirement the plane could not show is one bullet). The requirements table,
**How it was checked**, the system recap, the level table, check ids, intent, root cause and the agent's own report are folded into
collapsible sections. A PR title is at most 100 characters; a campaign step's is `Step N of M: <step> (<campaign>)`.

**Follow-ups (outside this change)** — Things the reviewer saw that the change leaves undone or exposed, such as the same bug in
code the ticket told the coder not to touch. Shown folded under "Other things noticed", not in "Needs your eye". The reviewer writes them in `followUps`.

**Two keys** — A PR is mergeable only with both a passing verification result for its exact head commit and a human
approval of that same commit. Approvals of older commits do not count.

**Data request** — A structured ask (`dataRequests: [{ source, ref, why }]`) an investigator or coder writes when it needs outside data. The engine, not the agent, decides it (source usable, ref named word for word in the ticket or an owner answer, budget), fetches through the broker, scrubs, and gives the same role one extra round with a `## Data you asked for` section. The reviewer never takes part. See `mcp/README.md`.

**Approval mode** — A data source's `approval` setting: `owner` (default) asks the owner one question the first time an agent asks for a ref (reply exactly `approve` to allow, anything else refuses), `auto` does not ask.

**Data source** — Something the engine may read for an agent: a built-in adapter (factory code calling the vendor's read-only web API) or an MCP server (a hosted URL or a pinned local program). Both are entries in `<workspace>/mcp/servers.yaml` and go through the same broker. MCP is optional.

**MCP broker** — The engine-side client (`src/mcp/broker.ts`) that reads from an MCP server the owner approved in `<workspace>/mcp/servers.yaml`. It runs on the host, calls only allowlisted read-only tools, removes email addresses and credentials from every answer (and withholds the whole answer if it cannot), cuts it to a size, and hands the investigator and coder a quoted summary. Agents never get an MCP tool, and the reviewer never gets the data. The event log keeps the tool name, an argument hash and sizes, never content. See `mcp/README.md`.

**Infrastructure fault** — A failure that says nothing about the change: Docker's credential helper hung or was killed, the Docker daemon stopped answering, a registry rate limit or timeout, a dropped download, a full disk. `src/verify/infra.ts` tells it from a defect (when unsure it is a defect). The plane retries it; if it persists the level is "not run: infrastructure", the gate is flagged and never failed, no repair round is used and no coder is told about it. The service re-verifies later and alerts once if Docker stays broken.

**Integration branch (`factory-integration`)** — A non-deploying branch the factory may merge into. Nothing deploys from
it; a person promotes from there.

**Restore tag** — A tag placed on the integration branch's tip before each merge, so any merge can be undone.

**Revert PR** — Opened automatically if a check fails after a merge.

## Publishing, authorisation and recovery

**Staging** — Candidates are built in a local bare repo, `<state>/staging/<repo>.git`: a mirror of the real repo's branches plus
`refs/staging/<sha>`. The plane verifies from there. Only when the gate passes or is flagged is the exact verified commit pushed to
the real code host, so a failed gate leaves nothing on GitHub.

**Verified set** — The exact commit the plane verified for each repo in a PR set. A PR is mergeable only at that commit, and only
if the PRs are exactly the verified repos.

**VerifyRequest** — The one record (ticket kind, bump scope, design mapping, criteria claims, plan, commits) that `run`,
`verify <ID>`, `verify --request` and the CI workflow all pass through, so every entry point applies the same policy.

**Reconcile** — At the start of an autonomous integration the factory asks the code host which PRs of the set are already merged.
A half-merged set merges nothing more; the factory opens revert PRs for the merged part, logs `half-merged` and alerts. Autonomous
integration is off by default.

**Jira owners (`adapters.jiraOwners`)** — The Jira account ids whose labels start work and whose comments answer questions. A label
counts only if an owner added it (read from the issue's history); control labels (`security-bump`, `advisory:*`, `ui`, `playbook:*`)
likewise. With none listed, the Jira tracker refuses to run.

**Pinned ticket** — When the backlog trigger queues a Jira ticket it records a snapshot (a hash of title, description, type and control
labels, plus attachment ids). If the ticket differs when work starts, the job is held and the owner is told, so an edit after approval
is never run unseen. Re-adding the work label (as an owner) approves the change.

**Self-filed ticket ids** — Jobs the factory files for itself under Jira are named `FACTORYALERT-n`, `FACTORYMAINT-n` and
`FACTORYSECURITY-n`, which a Jira project key cannot collide with. They run from a stored draft and never look up a Jira key.

**SAST (check S1)** — Static analysis of the code itself, run by `commands.sast` (Semgrep OSS, no account needed) on the base and the candidate after the unit tests pass. It flags only a finding the change introduced, matched on rule, file and the rule's message and never on a line number. It is advisory: it flags a pull request and never fails it, and a run that did not finish is `sast-not-run`, never clean.

**OSV-Scanner** — Google's open-source scanner for known vulnerable dependencies, driven by lock files and osv.dev, with no install and no account. `factory scan --osv` (or `scan: { osv: true }` on a repo) merges its findings with the native scanners' by advisory id, so an advisory several sources found is listed once.

**Dependabot alerts** — GitHub's own list of known vulnerable dependencies in a repository, free on private repositories. `factory scan --github-alerts` reads the open ones with the factory's token (it needs "Dependabot alerts: read"); a 403 or 404 means alerts are off or the token lacks that permission.

**Service lock** — `serve` writes a pid lock file in the workspace's state folder; a second `serve` for the same workspace is
refused while the first is alive, and a dead owner's lock is taken over.

**Patch capture** — How an agent's workspace becomes a patch: everything git would track, against the base commit. The index starts
from the base tree, so a tracked file that `.gitignore` also matches is not read as deleted. New files that `.gitignore` matches are
added only under `patch.includeIgnored` (documentation by default); other ignored files stay out and are reported, so an empty patch
says why. Each sandbox command runs in a fresh container, so the capture rebuilds its temporary index every time.

## Verification

**Verification plane** — The part of the factory that checks changes. It re-runs everything itself on fresh copies of the
code at exact commits; it never trusts an agent's claims. Only commands the plane runs count as evidence.

**Evidence folder** — `factory-evidence/<TICKET>/` in a repo with a PR, added by the factory (never an agent) as one commit on top of the verified commit when `evidence.enabled` is on: an index, screenshots, a GIF per journey and an H.264 `.mp4` video per journey when it fits. The PR head still counts as the verified commit because it differs only inside this folder (`verifiedOrEvidenceOnly`, from git). Deleted later by `factory evidence prune`, from the tree and not from history.

**Evidence manifest** — The plane's structured result: gate, levels, repro grade, sealed result, flags and reasons.

**Levels (L0 to L5)** — What a result proves, from weakest to strongest:
- **L0** static: types, lint, build.
- **L1** unit tests of each changed repo.
- **L2** contract: consumers' expectations match the provider's spec.
- **L3** partial integration: the changed service runs for real, others are mocked.
- **L4** full stack: everything real on synthetic data, with a browser.
- **L5** a deployed environment. The factory never runs this.

**Reached level** — The highest level whose checks all passed, stopping at the first level that did not. A level that does not
apply is skipped, not counted as a gap (see **Not applicable level**). A level above a failed one can still have passed; the
evidence says so.

**Not applicable level** — A level that has nothing to check by the shape of the change. Only L2 can be: it does not apply when
no changed repo provides or consumes an API and no other repo depends on one. It is shown as "not applicable" and does not cap
the reached level. A check that is missing or broken stays "not run" and does stop the chain.

**Requirement (R-1, R-2 …)** — One thing the ticket asks for, as a short testable sentence with the ticket's own words, written by the investigator before any code exists. The coder says which test, journey, case or file proves each (`proofs`); the plane decides the status (shown, proven from the patch, a change was made, claimed only, not shown, violated) from what it ran. A requirement that is a plain rule about the patch (files left alone, no dependency change, no email added) may carry a `constraint` tag, and the plane checks it from git. Shown in a table near the top of every PR. See the runbook, "Reading the requirements table in a PR". For a feature or chore, a new test file that fails on the base commit and passes on the candidate counts as shown (check T1, whole file). A changed test file the repo's runner did not run is flagged `test-not-collected` and its requirements are claimed only.

**Repro grade (R0 to R2)** — For a bug: **R0** no reproduction, **R1** a changed test fails on the base commit, **R2** a
journey fails on the base commit and passes on the candidate.

**Gate** — The verdict: **pass**, **flagged** (a person must look) or **fail**. Exit codes 0, 2, 1. On GitHub the factory posts it
as the commit status `factory/verification`: success (green) for pass, pending (yellow) for flagged with the text "Needs a human look (N): ..."
(setting `prset.flaggedStatus`), and failure (red) only for fail. A flagged commit is never treated as passed by `mergeable` or the
autonomous merge, whatever colour the setting gives it. The PR title ends in "· passed", "· needs review" or "· failed".

**Flag** — A reason a result is not a clean pass: removed assertions, sealed cases did not run, a browser
error seen, a new route with no journey, an invalid profile, and so on.

**Baseline** — The same checks run on the base commit. A level red on base too is "baseline red". It still fails the gate (tests must pass before a change can merge); it is only labelled "already red" so it is clear the change did not cause it. Higher levels still run, so the evidence shows how far the change gets.

**Base / candidate** — The commit before the change and the commit with it.

**Fake green** — A result that looks passing but is not trustworthy: assertions deleted, tests skipped, a patch that
changes nothing.

**Selftest** — `factory selftest`: feeds the gate known good and bad patches through the fake runner and checks the
verdict. If the gate passes a bad patch or fails the good one, it is not fit to judge agent work.

**Backtest** — Replaying closed bugs from `backtest/cases.yaml` to measure how often the whole loop gets them right and
whether the gate is ever wrongly green.

**Check cache** — Results stored by the exact tree content they ran on, so identical code is not re-verified.

**Workbench** — A throwaway container holding one checkout, in which the plane runs commands.

## Stacks, journeys and evidence

**Stack** — The set of services booted together for L3 and L4, as Docker Compose profiles on an internal network (no route
out), booting from empty every time. The engine has a base compose file; each workspace adds its own.

**Profile (compose)** — A named subset of the stack's services, for example `my-app` or `full`.

**Synthetic data** — Invented rows and users. Stacks and evidence use only these. The plane refuses credential-shaped
values.

**Journey** — A test written as data (JSON), not code: a list of steps. An HTTP step has a target service, a path and an
expected response. A browser step opens a page, clicks or fills, and expects what a user would see. A probe step reads the
database.

**Journey runner** — `verification/runner/journey.mjs`, run in a container with Playwright and Chromium on the stack network.

**Target** — The service a journey step talks to, by name (`pilot-api`, `web`).

**Probe** — A named, read-only SELECT against the stack's synthetic database, run with a read-only database role, so a
journey can check what was written, not only what the API said.

**Verification profile** — Per repo, under `verification/profiles/<repo>/`: how to run it, its probes, and a **feature
map**. A person reviews every change to one, because it decides what counts as proof.

**Feature map** — One file per feature: routes, how to reach it, which journeys prove it. Used for route coverage.

**Route coverage** — A new route with no feature and no `unmapped.txt` line flags the gate; so does a feature that names a
route that is gone.

**Unmapped route** — A route deliberately without a journey, each with a reason after `#`.

**Observed (browser errors)** — Console errors and failed requests a journey saw. A passing journey that saw errors flags
the gate. Calls to outside hosts fail by design on the isolated network and are listed, not flagged.

**Hidden cases** — Sealed and acceptance cases. They run on their own fresh stack, torn down with its volumes before any public
journey runs, and values that appear only in hidden case files are removed from public failure text, so a hidden value cannot reach
an agent through a later report.

**Sealed cases** — Acceptance journeys that no coding agent ever sees. A person writes them, or approves drafts of them (see
Sealed draft). Mounted only in the journey container. Reports carry counts and case numbers, never their content, and take
no screenshots. If they cannot be reached the run says "sealed cases did NOT run" and is never a pass.

**Sealed draft** — A hidden case that the discover step drafted and a person has not approved yet. It waits in
`<workspace>/sealed/proposed/<repo>/`, a quarantine that no coding agent can read and the plane never runs. Each draft is
marked "passes on the current code", "did not pass on the current code" or "did not run", from a run on the base commit.
`factory sealed approve` makes it a sealed case. `factory sealed reject` deletes it.

**Acceptance cases** — Journeys a person writes for one ticket, before it runs, in `<workspace>/acceptance/<TICKET>/`. The plane
runs them in the full stack as hidden cases (counts only), so the coder never sees or writes them. A feature ticket with none
cannot pass the gate (flagged); a failing case fails it. `factory acceptance new` writes templates (`.example` files the plane does not read),
`factory acceptance check` validates the cases without running them, and `factory feature-ready` is the pre-run checklist.

**Captures** — The recording (`.webm`) and Playwright trace of each browser journey. The evidence folder carries an `.mp4` made from the recording. Not taken for sealed cases.

**Review bundle** — `review.html` plus a zip of the evidence (pictures, video, traces, manifest) for a human reviewer. Never
includes stack logs.

**ProofShot** — A third-party tool that has an agent drive a browser and bundles proof. Evaluated in a spike and not
adopted.

## Discovery and maintenance

**`factory discover <repo>`** — A read-only agent proposes a profile, features, an unmapped list and journeys. The plane
checks the proposal: fixed file names only, the real profile loader, route lists compared with the routes the app prints on
the real commit, and every proposed journey run on the base commit. A person reviews accepted proposals and copies them in.

**`factory maintain <repo>`** — Re-checks a profile on the default branch: reads the routes and runs every journey.
Outcomes: **clean**, **changed** (profile is out of date; a proposed `unmapped.txt` is written) or **blocked** (journeys fail
or the stack cannot run; draft tickets are written, never sent). It never edits a profile.

**Doctor** — `factory doctor`: checks the environment, can boot the stack twice, and probes the sandbox.

## Primitives and the system recap

The idea of a primitive map and a recap block in each PR comes from the `visual-recap` skill in
[kcd-skills](https://github.com/kentcdodds/kcd-skills); the factory computes it from the diff instead of asking a model to write it.

**Primitive** — A capability of a repo with its own entry points and data, such as report generation, notifications or the API's auth.
Shared plumbing that much code depends on (database access, HTTP retry) is a primitive too.

**Primitive map (`docs/primitives/primitives.yaml`)** — A short machine-readable list, in the repo it describes: groups, primitives (id,
name, group, summary, the code paths that own it, its pages and ADRs) and invariants (rules that must keep holding). Written by a
`primitive-map` ticket, reviewed by a person. Where two primitives overlap on a file, the longer path wins. The plane flags a map that
names a path, page or ADR that is not in the repo.

**`primitive-map` playbook** — A one-time breakdown of a repo: at most 10 primitive pages in `docs/primitives/`, an index, the map, and
up to 6 draft ADRs in `docs/adr/`, all marked as inferred from the code. Selected with the label `playbook:primitive-map`. It writes
documentation only and changes no code.

**Repo skeleton** — Facts about a repo built from its tracked files with no model: routes, tables and columns, runnable scripts,
dashboard pages, which files import which, and which tests import what. Given to the agents of a primitive-map ticket so they start
from facts they cannot invent. `factory primitives <repo>` prints it. It is approximate: it reads Python, SQL and Next.js page files.

**Documentation fact check** — For a document the change adds under `docs/primitives/`, `docs/adr/` or `docs/architecture*.md`, the
plane checks every reference against the repo at that commit: file and folder paths, `path:line` pointers (the line must exist and not
be blank, except at the end of a range written as two references), `METHOD /path` routes, `name()` functions and relative links. A
reference that does not check out becomes a `doc-fact-unverified` flag. It checks that things exist, not that the page explains them
well; a page can pass and still be wrong about why.

**System recap** — A block at the top of a PR description, computed from the diff and the repo's primitive map. It names the primitives
the change touches, the classification and risk, any invariants near the change, the ADRs that shape the touched primitives, and a
generated diagram of how they depend on each other. No model writes it. A change that creates the map says "adds the primitive map".

**Classification (composes, extends, adds)** — The recap's roll-up. **Composes** (low risk): the change edits files a primitive already
has and adds no route, table, script or page. **Extends** (medium): it adds or removes a route, table, column, script or page, or adds a
new non-test file to a primitive. **Adds** (high): the map gained a primitive. A change that touches no mapped primitive is "none"
(low). Documentation under `docs/primitives/` and `docs/adr/` is never counted as touching a primitive.

## Speed and observability

**`factory trace <TICKET>`** — A readable account of one ticket from what the factory already wrote: when each step ran and the gap
before it, each agent's actions (files read, commands run, edits) and closing statement, every verification check with its time, and
the cost. `--verbose` lists every action.

**`factory watch <TICKET>`** — The live version of `trace`: prints each event as it is logged, each action an agent takes as it takes it
(read from the transcript the agent is still writing; a half-written line waits until it is complete), and each check the plane starts.
It ends by itself at a final phase (done, gate-failed, needs-info, stopped), or after `--timeout <minutes>`; `--once` prints what exists
and returns.

**`factory summary`** — Across every ticket in a workspace's log: a table of tickets with outcome, gate, level, cost and time; cost by
role and by model (with each role's share of the total); where the time goes (agents, verification and other, each the median over tickets; "other" is worked out per ticket first, and tickets run through the handoff runner are left out because they carry no agent timing); how tickets ended and why they stopped (causes grouped across tickets); flags that recur; and spend by day. `--since DATE`
limits it, `--json` gives the data.

**Stack concurrency (`verification.stackConcurrency`)** — How many full stacks the plane may run at once (default 3). The hidden cases,
the everyday journeys and the repro each get their own stack; each has a random project name and publishes no host port, so they
cannot collide. L3 and the L4 everyday journeys boot the same stack, so they share one boot.

**Stale stack sweep** — A run that is killed never tears its stack down. The plane removes factory stacks older than 6 hours when it
starts, and `factory gc` removes all of them.

**Agent browser (`agent.browser`)** — Optional, off by default. Lets the investigator and the coder look at the running app: the factory boots the
BASE commits' stack on an internal network, a Playwright sidecar joins it and a second internal network shared with the agent only, and the
agent's `browse` command (`open`, `snapshot`, `click`, `fill`, `screenshot`, `console`, `close`) talks to the sidecar with a per-run token.
Only paths on the stack are openable. What an agent sees is never evidence; the plane still runs and judges the journeys itself.

**Sandbox disks (`agent.tmpSize`, `agent.homeSize`)** — The two writable in-memory disks in an agent's sandbox (768 MB each by default).
They are RAM, so a full disk counts against `agent.memory`.

## Hosting and scaling

Proposed in `docs/proposals/0003-scaling-hosting-and-fleets.md`; none of the later levels is built.

**One serve per workspace** — Today the factory is one process per workspace on one machine with Docker. Concurrency is limited by that
machine (`budgets.maxConcurrentAgents`). A Linux VM with Docker works with no change; platforms with no Docker daemon do not.

**Ephemeral worker (level 3)** — A machine started for one ticket and destroyed after. It needs the state layer made shareable (event
log, queue, blobs, spend ledger), lease fencing, and a dispatcher and worker split.

**Managed Agents** — Anthropic's hosted agent service (beta): Anthropic runs the agent loop and a container per session. It could run
the agent roles behind the agent runner while the plane, gate and publisher stay the factory's. A spike on a real ticket comes first.

**Fleet / best-of-N** — A fleet runs many tickets at once (throughput only). Best-of-N generates several candidate patches, runs each
through the gate and keeps one that passes; it fits the factory because the gate is deterministic. Use it as a retry, not the default.

## Files and folders

**Onboarding (`factory onboard <repo>`)** — Looks at a repo's files, proposes its service-map entry (ecosystem, toolchain, install
and check commands), and with `--check` runs those commands in a container on a copy of the repo to see whether they work.
`--write` adds the entry to the workspace. Detects Node (npm, pnpm, yarn), Python, Go and Rust. Another language needs a
Dockerfile under `docker/` and a `toolchain:` line.

**Stackless repo** — A repo with no `stack` in the service map (a library, a CLI, a script collection). It is checked at levels 0
to 2; level 3, level 4 and sealed cases are "not applicable" and do not flag the gate. Give it a stack, a profile and journeys
later (`factory discover`) to prove behaviour.

**Service map** — `service-map.yaml` in a workspace: which repos exist, how to install, lint and test each, which it
consumes, how its contract is generated, and its stack settings.

**Contract** — The spec (for example `openapi.json`) a service provides and its consumers rely on, checked at L2.

**`factory.config.yaml`** — Settings: adapters, models, budgets, pricing, sandbox sizes, protected paths, `patch.includeIgnored`,
verification timeouts and stack concurrency. The engine has defaults; a workspace may carry its own, which replaces them.

**State directory (`.factory/`)** — Event log, run folders, cache, evidence. Git-ignored.

**`docs/plans/`** — Design plans, such as the verification-infrastructure plan with its progress notes.

**`docs/roadmap.md`** — What is done and what is left.

**`fixtures/`** — The demo: two apps, bug variants, a ticket, a canned plan and the demo workspace.

**Variant** — A fixture patch the fake runner replays, for example `human-fix`, `noop`, `weakened-test`, `console-error`.

**Design bundle** — A ticket's design material: reference images in `<workspace>/designs/<TICKET>/` (`factory design add`), the acceptance criteria written in the story, and any Figma links. The images and criteria go to the investigator and coder; A Figma link in the story (description, an owner's comment, or a Jira web link) is read on the host with `FIGMA_TOKEN`: the frames it names become `figma-<file>-<frame>.png` here, with a quoted summary in `figma.md` (see "UI tickets with a Figma link" in the runbook).

**Component library index** — A list of a UI repo's components (name, file, props, whether each has a story and a test), read from its files and given to agents so they reuse and compose before creating. Set by the `ui` block of a service-map entry (`factory onboard` proposes it).

**Criteria coverage** — For a ticket with numbered acceptance criteria, the coder names the test or story that shows each one (`criteria` in `out/evidence.json`). The plane opens the candidate and checks that the named test (an `it` or `test` with that exact name) or story (an exported story) exists. A criterion with none fails the gate and is fed back; a criterion waived with a reason is flagged. It proves no criterion was left out, not that the test is any good.

**Design comparison** — The plane builds the candidate's Storybook, renders the story the coder named for each reference image in a browser with no network, and compares the two by pixels. Under `ui.visual.passBelow` it passes, over `failAbove` it fails, in between it is flagged. The reference, the render and the diff go back to the coder and into `review.html` for the owner.

**Registry (projects)** — The file `~/.factory/projects.yaml`. It maps a repository's git root to its workspace, so `factory` commands run inside the repository need no `--workspace`. `factory init` writes it.

**verifySteps** — Optional field of the plan and of the coder note: 3 to 8 plain steps a reviewer can follow by hand, each an action and what to expect. Screened (no email address, no secret-looking string, at most 200 characters each) and shown under "How to check it yourself".
