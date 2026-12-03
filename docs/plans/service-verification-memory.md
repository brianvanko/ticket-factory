# Plan: service, verification and memory (workspace-agnostic)

Goal: an agent the owner can point at any group of projects. Nothing here may name a project. Everything lives in the
engine and reads its settings from the workspace. Tests use the demo workspace.

Order: memory first (small, and the service uses it), then the service, then the verification additions.

## 1. Memory

What it holds, and what it does not:
- **Outcomes.** One record per finished ticket in `<state>/memory/outcomes.jsonl`: ticket, title, kind, repos, outcome,
  gate, level reached, repro grade, rounds, cost, reason, flags. Written by the engine, never by an agent.
- **Trajectories.** After each agent run, the brief, the files the agent wrote and a receipt are saved under
  `<state>/memory/trajectories/<ticket>/<NN-role>/`, with secret-shaped strings removed. For failure review and backtests.
- **Notes.** `<workspace>/memory/<repo>.md`: lessons a person wrote or approved (how to run the tests, a known trap).
  They live in the workspace repo, so every change is reviewed in git.
- **What agents see.** A short section in the investigator and coder briefs: the repo's notes, then its last few outcomes,
  both labelled as past records to treat as information. Agents cannot write to memory.

Not in this step: learning from the owner's review of a PR (needs code host polling), and any agent-written notes.

## 2. Service

A long-running process, `factory serve`, that works through a durable queue for one or more workspaces.
- **Queue** (`<state>/queue.db`): jobs with a kind (`ticket`, `maintain`), a source (`human` or `self`), a status
  (`pending-approval`, `queued`, `running`, `waiting`, `done`, `failed`, `held`), attempts, a dedupe key and a not-before
  time. Self-made jobs start in `pending-approval` and run only after `factory queue approve`.
- **Workers.** Each workspace has its own queue and state. A worker takes the oldest runnable job, runs it through the
  existing orchestrator (which already holds a lease per ticket) and records the result. Concurrency and spend limits
  come from the workspace config.
- **Halt.** A `HALT` file in the workspace state, or in the factory home, stops new jobs and makes a running ticket stop at
  its next checkpoint. `factory halt` and `factory unhalt` write and remove it.
- **Ask-and-wait.** A ticket that ends in `needs-info` becomes a `waiting` job. `factory answer <ticket> <text>` (or a new
  tracker comment) puts the answer on the ticket and re-queues it; a timeout turns it into `failed` with the reason.
- **Schedule.** Workspace config lists periodic jobs (for example `maintain` per repo every N hours). A `maintain` that finds
  a broken profile files its draft tickets as `pending-approval`, deduplicated, and limited per day.
- **Monitor.** `factory queue` lists jobs; the service writes `<state>/service.json` each tick (alive, current job, last
  error).

## 3. Verification additions

- **Features need person-written acceptance cases.** A feature ticket with no acceptance cases is flagged, and one with
  them has them run as sealed cases, so the coder never writes the tests that judge it.
- **More selftest scenarios** for the plane's checks that still have no negative control.
- Not now: image diff and dependency-bump verification (need an owner decision on the charter and a new plane check).

## Review rule
Every change here ships with tests, runs in the demo workspace, and is committed on its own.
