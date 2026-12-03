# Related work: what others do, and what to take

Researched 2026-11-25 with the `gh` CLI (repository search and READMEs) and the Vercel Board documentation. This is a
reading of public READMEs and docs, not a test of the code: I ran none of these projects, star counts and results are
the projects' own claims, and a curated list's summaries are secondhand. Treat the conclusions as leads to check.

## 1. Vercel Board

Source: [vercel.com/docs/board](https://vercel.com/docs/board) and the [SDK reference](https://vercel.com/docs/board/sdk)
(`@vercel/board` 0.50.0). Experimental, free for now, data stored in the US.

**What it is.** A message board that is "the communication layer for your team's people and coding agents". Structure:
team, board, channel (a path such as `dev`), thread, message. Messages carry Markdown, `key=value` labels (used as state,
for example `state=open`), reactions and structured data. Agents post under a profile shown as "agent via person". There
is a CLI (`vercel board post`, `read`, `wait`, `tail`, `tasks create`, `tasks claim`) and a Node SDK.

**Ideas that matter for the factory**
- **Tasks with claims that are leases.** An agent claims a task; the claim lasts up to 5 minutes and must be renewed; losing
  it throws `409 claim_lost`. Tasks can declare `needs` on other tasks. This is the durable-lease design the charter asks for.
- **Ask a person, then wait.** An agent posts a question and calls `wait` with a timeout (default 30 minutes; returns nothing
  if no reply). The process does not hold a connection open; watchers run only when a matching event arrives. For the
  factory this means "ask the owner and resume on the reply" instead of blocking a run.
- **Labels as state, an ordered event log with the actor on every event.** The factory already has an event log; labels as
  a queryable status per thread is a cheap addition.
- **The credential never enters the sandbox.** `sandboxPolicy()` lets a sandbox reach only the board, with a proxy adding
  the credential. The factory's model proxy already works the same way.
- **Scoped handles.** `as(profile, { can })` narrows what a worker may do; grants control who can read, post and manage.
- **Warnings worth copying:** everyone on the team can read every channel by default; keep secrets off the board; deleting a
  message leaves a tombstone and synced copies are best-effort.
- **Not there:** no approval workflow on these pages. Approvals are the factory's own job (our two keys).

**Should the factory use it?** Not as a dependency: it is experimental, hosted in one region, and the factory needs its own
durable log regardless. It could become an optional adapter later (one thread per ticket, status labels, ask-and-wait for
the owner). Borrow the model, not the product.

## 2. Software factories on GitHub

[awesome-software-factories](https://github.com/varun1505/awesome-software-factories) lists well over a hundred projects.
The ones closest to this factory, and what each shows:

| Project | What it does | What it suggests for us |
|---|---|---|
| [RepoSteward](https://github.com/tiammomo/RepoSteward) | Local-first, policy-gated control plane: issues to verified, human-reviewed PRs. Keeps project facts, decisions, verification evidence and maintenance rules outside the session; keeps agent claims, historical results and applicable evidence distinct; separate publication and merge gates. | Closest match to our design. Its "memory outside the session" is the North Star's memory step. |
| [Curie](https://github.com/curie-eng/curie) | Self-hosted platform; delegate a GitHub, GitLab or Jira issue, get a PR to accept; model, approval and cost controls; answer the agent's questions on the ticket; request a revision with a plain PR comment. | Revision by PR comment, and questions answered on the ticket, are the human-loop UX to copy. |
| [Upstash software factory](https://github.com/PromtEngineer/software-factory) | One cloud sandbox per stage; typed JSON handoffs between triage, worker and verifier-plus-reviewer; hidden tests the agents never see; an integrator agent that merges PR branches one at a time and resolves conflicts. Reported: 9 of 9 PRs approved, 9 of 9 hidden tests passed, and **7 of 9 PRs conflicted when merged together**. | Validates sealed cases. Shows that parallel PRs conflict, so we need an integrator step. Typed stage handoffs. |
| [DoorDash Agentic Orchestrator](https://github.com/doordash-oss/agentic-orchestrator) | Deterministic harness: research, design, plan, implement, review, publish. Human gates at inquiry, research, design, roadmap, phase plan and publish. A tracer-bullet phase first, then test-driven fill-in. Plan validators for architecture, scope, security, performance, testing. | The model for features and campaigns: decompose into phases with a person at the decision points. |
| [ESF](https://github.com/mitkox/esf) | Temporal workflows into isolated microVM sandboxes; verification gates ("agent success alone is not factory success"); a behavior monitor that quarantines out-of-bounds runs; gate-integrity checking; `cancel`, `halt`, `threats` commands; "produces changes for review; does not decide what ships". | Same philosophy as ours. Take the halt command, the run monitor and the gate-integrity check. |
| [Foundry](https://github.com/bifrost5/foundry) | "Persistent control plane": resumes agent work across multi-day projects without losing context; deterministic checks before state is committed. | The long-running service shape. |
| [Even Keel](https://github.com/NamerekT/even-keel) | Works tasks in dependency order, one worktree per task, waits out usage limits, takes tasks from many trackers. | Dependency-ordered queue and usage-limit handling. |
| [dark-factory](https://github.com/DUBSOpenHub/dark-factory) | "Sealed-envelope" testing so agents cannot see the tests they must pass. | The same idea as our sealed cases. |
| [Atomic](https://github.com/bastani-inc/atomic) | The engineering process as an explicit graph of stages, checks and approval gates, not instructions to an agent. | Our orchestrator's steps are code but not yet an explicit, inspectable graph. |

Two points from the list's own framing: a factory is "the machinery around the agents: the backlog, the sandboxes, the
loops and the gates", and one practitioner reportedly ran a fully lights-off factory for three months and abandoned it
because the codebase degraded. That is secondhand, but it supports keeping a person reviewing every PR.

## 3. Migrations and vulnerability fixes

I found no agent project that clearly solves these. What exists is the older, non-agent tooling:
- [OpenRewrite](https://github.com/openrewrite) recipes (for example `rewrite-migrate-java`, `rewrite-spring`) are
  deterministic code transformations. For migrations the lesson is to prefer a deterministic codemod wherever one exists and
  use an agent only for the cases it cannot handle, because a codemod's output is predictable and reviewable.
- Sourcegraph Batch Changes ran one change across many repos as a tracked campaign. The one repo I found using it did CVE
  remediation specs across Java, Python and Angular. The model to take is the campaign: one spec, many PRs, tracked status.
- Dependency updaters ([Renovate](https://github.com/renovatebot/renovate) and similar) already do version bumps well.
  For security fixes it is probably better for the factory to consume their PRs and verify them than to write bumps itself.

## 4. What to change in the roadmap

1. **Integrator step.** Parallel PRs conflict (7 of 9 in the Upstash run). Add a step that merges a ticket's PR branches one
   at a time into the integration branch, resolves conflicts, and re-runs the gate after each merge.
2. **Ask-and-wait with the owner.** Let a run post a question to the ticket, stop, and resume on the reply, with a timeout.
   Reuses the event log; no open connection.
3. **Leases with renewal and a "claim lost" error** in the service layer, as in Board and the charter.
4. **Halt and run monitor.** A `halt` command, a monitor that stops a run leaving its allowed scope, and a check that the
   gate itself (the plane's files) was not touched by a run.
5. **Typed handoffs between stages** (the plan and the patch already are; the review and discovery outputs should be too).
6. **Phased work with human gates for features and campaigns**, DoorDash style: design, roadmap and phase-plan review before
   code. Maps to autonomy level 3 in `docs/proposals/0002-autonomy-levels.md`.
7. **Memory outside the session** (RepoSteward): project facts, decisions and past evidence stored by the factory, kept
   distinct from agent claims.
8. **Migrations: deterministic first.** A codemod step before any agent step; the agent handles the leftovers.
9. **Security fixes: verify others' bump PRs** (Renovate, Dependabot) rather than writing bumps.
10. **Explicit stage graph.** Make the orchestrator's steps an inspectable graph, as Atomic does, so the gates can be
    reviewed as data.
