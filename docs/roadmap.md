# Roadmap

Where the factory stands and what is left, as of 2026-12-01. The charter (the project rules in `AGENTS.md`) says what it
is for; `docs/plans/verification-infrastructure.md` has the detail of the verification plane; `docs/runbook.md` is how to
operate it. Order inside each group is the suggested order.

## North Star

The factory becomes a long-lived, deployed agent that can, on a person's own repos:

- research and fix issues,
- build new features,
- carry out long-running migrations,
- resolve security vulnerabilities,
- create new components,

and that keeps its own verification knowledge current. The inspiration is P-Stack: an agent discovers how to launch,
sign in to, seed and observe each project, writes that down as a reviewed profile and feature map, and keeps it honest as
the code changes. The factory adds the part P-Stack leaves out: the checks themselves are run by the verification plane
and tied to exact commits, so an agent never grades its own work.

**Standing rule: every change reaches the owner as a pull request, and the owner reviews it.** The factory never merges its
own work unreviewed. Autonomy means how far it gets before the PR and whether it may start work itself, not skipping review.

## Where we are against the North Star (2026-12-01)

Roughly half way for "research and fix issues" on one repo; much less for the rest. The checking half is built and has been
used for real. The long-lived service, self-started work and most of the non-bug kinds of work are built but have not run
for real.

**What real use has shown.** The real Docker runner, with real models, Jira and GitHub, has taken 31 tickets on the pilot
(the pilot, see [pilots.md](pilots.md)): 23 reached an open draft PR, 4 stopped at the gate (a reproduction that still failed, or a failing level), 2
were stopped because a patch was rejected twice, 1 waits for an answer and 1 never started. The owner reviewed and merged
the PRs that were fixes (for example the batching, reconnect and critical-jobs work, its first merged PRs). A ticket
costs about $0.50 to $5; one large ticket spent $5.33 against its $5 cap. Real use also found real bugs in the factory
itself (a fix round that could not start discarded a passed candidate; a direct run ignored the owner's answer on Jira), both
fixed. What it has not shown: the false-green rate, because no backtest has run, and any work on a second repo.

**Works, used for real**
- Durable and resumable: the append-only event log and `resume` survive crashes; one worker per ticket by lease.
- Trustworthy verification: the plane re-runs everything itself, with hidden sealed cases, probes and a gate that fails on any red level.
- Jira intake and GitHub draft PRs (branch push, commit status, ticket comment), the budget caps and the kill switch.
- The `needs-info` outcome: the question goes to the ticket; `factory run` / `resume` now take the owner's answer from the tracker.
- Reviewer with two axes and bounded review-driven repair rounds; `explore` before a campaign; advisory mutation testing; campaign draft lint (proposal 0006).
- Verification of bug fixes and of small features and refactors on one Python and Node repo.

**Built and unit-tested, never run for real**

| Piece | State |
|---|---|
| Service (`factory serve`: scheduler, durable queue, several workspaces, kill switch, monitoring) | Unit-tested. Never run as a long-lived process. |
| Self-started work (scheduled `maintain`, vulnerability scans, alert inbox, labelled backlog) | Everything it files waits for approval and is rate-limited. Never run for real. |
| Memory (outcomes, scrubbed trajectories, owner notes, `factory retro`, `factory learn`) | Outcomes and notes feed the briefs; `retro` is built, not yet used on a real ticket. |
| Migrations (campaigns) | Draft plan, owner approval, one ticket per step, invariants, irreversible steps left to a person. A `migration` playbook plans reversible code migrations with a codemod; an irreversible step must be rehearsed with the repo's own `commands.rehearse` on the synthetic seed (no network) before a person is asked. Unit-tested with fakes; never run for real. |
| Security fixes | Behind a switch that is off (`security.dependencyBumps.enabled`; off by default). Shown on a sample only. |
| Features from a person-written spec | Needs acceptance cases a person wrote; without them the gate is flagged. `factory acceptance new`, `factory acceptance check` and `factory feature-ready` help the owner write and check them. Not shown on a real feature. |
| UI work | The render and diff step ran on a real Storybook build; not yet with a real agent. |
| New components | Shown on a sample Go component; the ticket now carries a `component` playbook. Not run for real. |
| GitHub runner (`.github/workflows/factory-run.yml`) | Fake-tested only; needs a self-hosted runner. |
| Earned autonomy | Proposal only (`docs/proposals/0002-autonomy-levels.md`, not accepted). Nothing can be promoted without a backtest. |

What stands between today and the North Star (suggested build order):

1. **Run the service for real** on one workspace (`factory serve`), starting with answers and the queue, then scheduled `maintain` as drafts.
2. **Real-database proof for the pilot.** Every pilot PR says it was checked with fakes or SQLite; production is Postgres. A plane check that runs the repo's Postgres tests against a throwaway database closes that gap (see the Verification plane list).
3. **Backtest** against past human fixes to measure the false-green rate. Needs a real-model run and a budget; nothing about autonomy can be decided without it.
4. **A second repo,** to find what is specific to the pilot.
5. **Memory in use:** run `retro` on real tickets and feed what it finds back into playbooks and briefs.
6. **Security fixes, campaigns and features** on real work, after the owner's charter and autonomy decisions.
7. **Earned autonomy,** from the backtest and the record of reviewed PRs.

Always outside the factory, at any level: production deploys, running migrations on real data, secrets and their rotation,
CI and deploy configuration, force-push.

## Done
- The engine and project files are separate: a **workspace** folder holds one group of projects ([reference](reference.md), "Workspaces"). The pilot is the first (a local git repo, not on GitHub; see [pilots.md](pilots.md)).
- Orchestrator and event log, sandboxed agents behind a model proxy and an egress allowlist, verification plane (L0 to L4, reproduction grades, sealed cases, baseline-aware gate, advisory mutation check), local and GitHub code hosts, Jira and file trackers, per-repo stacks and toolchains, browser journeys with pictures, video and traces, review page and bundle, route coverage, probes with a read-only role, `discover`, `maintain`, `explore`, `retro`, campaigns with lint, playbooks, memory and `learn`, the service layer, selftest scenarios, `onboard` for Node, Python, Go and Rust.
- First real tickets on the pilot through plan, code, verify, review, draft PR and the owner's merge into the `factory-base` integration branch.
- `factory doctor` also flags code that exists only in the owner's checkout (a gitignored folder that tracked code imports).

## Needs you (blocked on a person)
1. **Run `factory serve`** (or decide not to) so answers, queued work and scheduled jobs run without a person at the terminal. A supervisor setup is in `docs/runbook.md`.
2. **GitHub runner:** register a self-hosted runner with the label `factory`, create the `factory` environment with a required reviewer, and set `FACTORY_WORKSPACE` (`docs/runbook.md`).
3. **Pilot PRs waiting for a decision:** the older cleanup PRs that target a deploying branch.
4. **PILOT-4:** the production type of `widgets.published`, if still wanted (the question is still open on the ticket).
5. **Budget:** whether big tickets get a higher `budgets.perTicketUsd` (one run can be given more with `--budget`).
6. **Decisions:** accept or change the autonomy-levels proposal, and whether the charter may allow a narrow lockfile-only dependency-bump path.
7. **Off-machine backup** of `.factory/` state and the sealed cases (`factory backup` exists; where the archive goes is yours to choose).

## Verification plane
1. **Tests against a real Postgres** for a repo whose production database is Postgres (a throwaway database on a private network, run after the unit tests). Without it the real-database tests skip.
2. **Show the review bundle in the PR.** Built, off by default: with `evidence.enabled` the factory adds one commit per PR with `factory-evidence/<TICKET>/` (screenshots, a GIF per journey, an index) and shows it inline; `factory evidence prune` removes old folders. Not yet seen on a real GitHub PR, so how it renders in a private repo is unconfirmed, and nothing has run on real work with it on.
3. **Multi-repo discover and maintain:** both boot only the one repo's image; stacks that need other repos' images fail.
4. **Maintain on a schedule,** plus an agent step that decides "app broke" vs "journey wrong" (read-only, never edits).
5. **Sealed cases for more repos,** and a process for a person to add or retire them without agents seeing them.
6. **Per-repo migration and dependency protection** (charter: never autonomous).

## Agent loop
1. **Backtest** against past human fixes, to measure the false-green rate before trusting the gate with more.
2. **Playbooks:** write the pilot's playbooks in its workspace (how to run its tests, conventions, known traps); review each like a profile. Make the reference playbooks runnable as their prerequisites land: campaigns (`multi-phase-plan`), a workspace benchmark and keep-or-revert loop (`hillclimb`), an image-diff gate (`visual-parity`), an "explain" ticket kind (`teach`).
3. **Features from a person-written spec:** the tooling is built (`factory acceptance new` and `check`, `factory feature-ready`, runbook "Run one real feature"); what is missing is one real feature written and run by the owner.
4. **Selection among several candidates** and a critic: only after the backtest shows it saves cost without lowering quality.
5. **Second review round for test-only requests** is on for the pilot workspace (`verification.reviewFixRounds: 2`); keep it if the extra cost is worth the fewer follow-up tickets.

## Any repo (the point of the engine)
Done: `factory onboard` for Node, Python, Go and Rust; a repo may have no stack. Python, Go and Rust are shown on small fixture
repos (`fixtures/pylib`, `fixtures/golib`, `fixtures/rustlib`): `onboard --check`, the gate at L0 and L1 with the reproduction from
a new test, and the owner's hidden tests run by name (selftest scenarios `python-*`, `go-*` and `rust-*`). Python and Node are shown
on the pilot for real. Not shown: L3 and L4 stacks for Go and Rust, a real Rust or Go project, and test-by-test failure ids for Go
and Rust (see `docs/setup.md`, "Known gap for Go and Rust"). Still to do: more ecosystems (JVM, Ruby, PHP,
.NET) as Dockerfiles; onboarding that also drafts the stack and journeys; reading a repo's CI file to learn its real
commands; monorepos with several packages; private package registries and the secrets they need.

## Making it shareable
1. **Licence** for the engine repo (none yet) and a decision on who may see the charter.
2. **Put each workspace in its own private GitHub repo,** and keep sealed cases only there (they are still in the engine repo's git history).
3. **Workspace-owned toolchains:** a workspace can add Dockerfiles for its services, but a new language toolchain image still has to be added to the engine's `docker/`.
4. **Backtest cases** (`backtest/cases.yaml`) still sit in the engine; they belong to a workspace too.

## Scaling and hosting (proposal)
`docs/proposals/0003-scaling-hosting-and-fleets.md`. In short: one Linux VM with Docker now, with alerts through the existing
`webhook` channel; a separate machine or pod per task needs a shareable state layer and is not worth building until the
queue is regularly deep. Anthropic's Managed Agents could run the agent roles behind `AgentRunner` and is worth a spike
after the real-model backtest. A fleet raises throughput only; best-of-N candidates is the swarm that fits the gate.

## Deliberately not now
Product discovery and idea-to-production building (the Codex proposal); autonomous deploys, migrations, force-push,
secrets, CI changes and dependency changes (charter); ProofShot (spike says no); Sandcastle or another sandbox library
(the factory has its own container, model proxy and egress controls).
