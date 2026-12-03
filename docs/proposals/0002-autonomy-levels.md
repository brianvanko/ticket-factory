# 0002. Autonomy levels (proposal)

Status: **proposed**, 2026-11-25. Not accepted. Nothing here changes the charter until the owner accepts it.

## Context

The charter has one global rule: autonomous up to a merge into a non-deploying integration branch, with a short list of things never done autonomously. That fits "ticket in, verified change out". The North Star in `docs/roadmap.md` is wider: a long-lived agent that researches and fixes issues, builds features, runs long migrations, resolves security vulnerabilities and creates components. Those are different kinds of work with different risks, so one rule is too coarse. A fix to a typo and a database migration should not share a setting.

**Standing requirement, not a phase:** every change reaches the owner as a pull request that the owner reviews. The factory does not merge its own work without that review. The levels below govern how far the factory goes before the PR and whether it may start work on its own. They never remove the review.

## Proposal

Autonomy is set **per workspace and per kind of work**, and raised only on evidence.

### Levels

| Level | The factory may | A person is involved |
|---|---|---|
| 0 Research | Read code and feeds, write a report or a draft ticket. No branches. | Reads the report. |
| 1 On request | Take a ticket a person wrote and open a draft PR with evidence. | Writes the ticket, reviews the PR. |
| 2 On its own initiative | Open its own tickets (from maintain runs, alerts, vulnerability feeds) and work them to a draft PR, within a budget and a rate limit. | Approves a self-made ticket before work starts at first; later reviews the PR only. |
| 3 Campaign | Run a multi-step change (a migration, a rollout of a new component) as a sequence of PRs, each reviewed, with a checkpoint between steps. | Reviews every PR and signs off each checkpoint. |

Always human, at every level: production deploys, running a migration against real data, secrets and their rotation, CI and deploy configuration, force-push, deleting data outside a diff, and merging. These are not levels; they are outside the factory.

### Starting point and ceiling by kind of work

| Kind of work | Now | Ceiling to aim for | What verification must add first |
|---|---|---|---|
| Bug fix | 1 | 2 | Backtest numbers (see below). |
| Maintenance (profiles, journeys, drift) | 1 | 2 | Nothing new; `maintain` exists. |
| Security fix (dependency bump) | 0 | 2 | A narrow path for lockfile-only bumps: full tests, a vulnerability re-scan, and a check that the bump does nothing else. Today dependency changes are refused outright. |
| Feature | 0 | 1 | Acceptance criteria written by a person or a different agent, never by the coder. Journeys written by the same agent that wrote the code prove nothing. |
| New component | 0 | 1 | A profile and journeys for the new component, and a person's decision on structure before code. |
| Migration | 0 | 3 | A campaign tracker, reversible steps, rehearsal on copied synthetic data, an invariant check between steps (row counts, shadow reads), and a person at each irreversible step. |

### Promotion evidence (numbers are the owner's to set)

Raising a kind of work one level needs all of:
1. A backtest of that kind of work with a wrongly-green rate at or below a threshold the owner sets.
2. A run of consecutive reviewed PRs of that kind accepted without rework (the owner sets the count).
3. No sealed-case escape in that run: nothing the sealed cases should have caught reached a reviewer.
4. A written note by the owner recording the change and why.

A single serious miss (a merged change that broke something the gate called fine) lowers that kind of work one level until it is re-earned.

### Guard rails that apply to any self-started work

- A per-workspace queue with a concurrency cap and a daily budget, checked in code.
- Leases, so two workers never take the same job.
- Deduplication of self-made tickets, and a rate limit.
- External text (vulnerability descriptions, alerts, issue bodies) is treated as untrusted input to the agents, never as instructions.
- A kill switch that stops all workers and leaves state intact.
- Credentials scoped per workspace and as narrow as the work allows.

## Consequences

- The charter's "never autonomous" row becomes a short, fixed list of things outside the factory, plus this table for everything else.
- Several pieces must exist before level 2 or 3 is real: the service layer (queue, leases, central workspace loading), self-started intake, persistent memory of the codebase, campaign tracking. They are listed in the roadmap.
- Features and migrations cannot be verified by journeys alone. The verification plane stays the ground truth for "does it work as specified"; a person or a separate agent supplies "what was specified".

## Open questions for the owner

1. The promotion thresholds in "Promotion evidence".
2. Whether self-made tickets (level 2) need approval permanently or only until a track record exists.
3. Whether any kind of work should ever be allowed to merge after review without a second look, or whether review is always the merge decision.
