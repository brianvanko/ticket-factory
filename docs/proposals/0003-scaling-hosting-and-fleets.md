# 0003: Scaling, hosting, managed agents and fleets

Status: proposal. Nothing here is built. Written 2026-11-29 after the first real-model runs (FAC-2, FAC-3); by 2026-12-01 the factory had run 31 tickets on one Mac, and a large one spent $5.33.

It answers four questions: where the factory should run, what it would take to run each task on its own machine or pod, whether
Anthropic's Managed Agents could do the agent work, and whether a fleet or swarm makes sense.

## Where we are

- One `serve` process per workspace. It owns the queue (`queue.db`), the event log (`events.db`), the leases and the proxy
  ledger, all local files. A pid lock refuses a second `serve` for the same workspace.
- Every agent run is already a fresh, throwaway Docker container (no secrets, no direct network, read-only root). Every
  verification starts its own stacks. So isolation per task exists; separate machines per task do not.
- Concurrency is bounded by one machine: `maxConcurrentAgents` (2), about 2 CPUs and 1.5 GB per agent, plus the stacks.
- Measured on FAC-3 (a bug fix): about 4.5 minutes end to end, $0.64. Roughly half is model time (investigator 52 s, coder
  39 s, reviewer 32 s) and half is verification (137 s). Opus roles are about 80% of the spend.

## Hosting options (summary)

A plain Linux VM with Docker works today with no engine change (recommended first step: one EC2 instance, 4 vCPU and 16 GB,
see the deployment guide when written). Container platforms with no Docker daemon (Fargate, Cloud Run, Fly apps, Railway,
Render) do not work. The rest of this file is about going beyond one machine.

| Level | What | Engine work |
|---|---|---|
| 1 | One big VM, raise `maxConcurrentAgents` | none |
| 2 | One VM per workspace or repo | none (a `serve` per VM) |
| 3 | Ephemeral worker (VM) per task | state layer made shareable, dispatcher and worker split: large |
| 4 | Pod or ECS task per task | all of 3, plus a sandbox port and a stack-boot port: largest |
| M | Managed Agents run the agent roles | a new `AgentRunner`, plus a spike first: medium |

Do not build 3 or 4 until a measured need exists (see "When to build what").

## Level 3: an ephemeral worker per task

Goal: a scheduler starts a machine, the machine runs one ticket, reports, and is destroyed. Many tickets at once, no idle cost.

### What has to change

1. **Split `serve` into a dispatcher and workers.** The dispatcher polls triggers (Jira, schedules, alerts), keeps the queue
   and launches workers. A worker takes one job and runs `runTicket`. Today both are one process. `Service` in
   `src/service/service.ts` is where the split goes; `runTicket` stays as it is.
2. **A shared event log.** `EventLog` is SQLite with append-only triggers and a unique key per step. Put it behind an
   interface and add a Postgres implementation with the same guarantees: unique `key`, no update or delete, `once` and
   `onceEffect` semantics unchanged. All the idempotency in `src/orchestrator.ts` depends on this one property.
3. **Lease fencing.** Leases are rows with an expiry. With several workers a stale one must not write after losing its
   lease: give each lease a generation number and have every external write check it (`stillHeld()` already exists as the
   checkpoint). This also closes the open part of Codex finding 13 (lease-generation and ambiguous-write fencing).
4. **A shared queue.** `queue.db` becomes a table claimed with `SELECT ... FOR UPDATE SKIP LOCKED` (or SQS plus a table for
   status). Keep `pending-approval`, `waiting`, `held` and the kill switch as they are.
5. **Shared blobs and evidence.** Patch blobs, evidence manifests and run folders go to an object store (S3) behind a
   `BlobStore` interface. Resume already verifies sha256 on every read, so integrity is covered; the change is where the
   bytes live. Backup and restore get simpler (the store is the backup).
6. **A shared spend ledger and proxy.** The model proxy's ledger (`proxy-ledger/ledger.json`) is local and the hourly
   counter resets on restart (an open finding). Move reserve-then-settle to the shared database with an atomic reservation,
   so the per-ticket and daily caps hold across workers. Run tokens are signed with a shared secret from the secret store.
   Each worker runs its own proxy container or all workers use one proxy service.
7. **Staging mirrors.** Today a bare mirror of every service-map repo sits in `<state>/staging/`. A cold worker has none.
   Either fetch shallow clones of the repos a ticket needs (the staging is derived and can be rebuilt), or keep a shared
   mirror. Measure fetch time before choosing.
8. **A worker image.** Docker must run on the worker. Bake the factory images (`factory-agent`, `factory-verify`,
   `factory-journey`, the toolchain images) into the machine image so a start does not rebuild them. Cold image builds
   would otherwise dominate the 4.5 minutes.
9. **Scheduler and lifecycle.** Something launches workers (an auto scaling group with a queue-depth signal, Step Functions
   or a small controller). Use spot capacity only if a lost worker is safe: a dead worker's lease expires and the job is
   queued again, which the event log already handles.
10. **Secrets.** Workers read tokens from the platform secret store (IAM role plus Secrets Manager), not the macOS keychain.
    `src/secrets.ts` gets a second backend.
11. **Memory and notes.** Workspace memory (`memory/`) and the knowledge summary move to the shared store or to git.
12. **Observability.** `factory trace` reads the event log and run folders, so it works once those are shared.
13. **Tests.** Fault injection across processes: a worker killed after an external write and before the log write; two
    workers racing for one job; a stale worker writing after its lease expired. Run `selftest` with two workers.

### Order

1. Interfaces first, with the current implementations behind them: `EventLog`, `BlobStore`, `Queue`, `SecretStore`. This is
   useful on one VM too (S3 backup, easier tests) and changes no behaviour.
2. Lease generations and fenced writes.
3. Postgres log and queue; shared ledger.
4. Dispatcher and worker split on one machine (two processes).
5. Worker image and scheduler; run two workers on separate machines.

My estimate is several weeks of focused work, dominated by 2, 3 and 13. Treat it as a guess until step 1 is done.

## Level 4: a pod or ECS task per task

Everything in level 3, plus the places that assume a local Docker daemon.

1. **A sandbox interface.** `src/sandbox/launcher.ts` and `src/agents/docker-runner.ts` start containers with the Docker CLI.
   Define a `Sandbox` interface (start, exec, copy in, copy out, stop, logs) and write a Kubernetes (or ECS) implementation.
2. **Re-express the isolation controls.** No secrets, no service account token, read-only root, tmpfs for `/tmp` and
   `$HOME`, non-root user, CPU and memory limits, a time limit. The egress allowlist is a squid container today; Kubernetes
   NetworkPolicy has no domain allowlist, so keep squid as a proxy pod and add a deny-all policy with an exception for it.
   The model proxy needs the same treatment.
3. **Copy in and out.** `copyOut` refuses anything that is not a plain file (lstat walk, size and count caps, measured inside
   the container first). Reimplement on pod file copy and keep every one of those checks and their tests.
4. **Stack boots.** Verification boots `docker compose` stacks (the app, its database, the journey runner). On Kubernetes
   that means either translating the stacks to manifests, a per-run namespace, or running Docker on a dedicated node pool
   with a privileged-free runtime (Sysbox, gVisor, Kata or Firecracker). The hybrid (pods for agents, VMs with Docker for the
   plane) is the cheapest route and avoids translating stacks.
5. **Image builds.** Candidate images are built with `docker build`. Use BuildKit or Kaniko and a registry.
6. **Selftest.** Every scenario that checks the sandbox (`doctor --sandbox`) needs an equivalent.

Only worth it if you already run Kubernetes and want one platform. Otherwise level 3 on virtual machines is cheaper and safer.

## Managed Agents (Anthropic's hosted agent service)

What it is, from Anthropic's reference documentation (beta at the time of writing; check the live docs before relying on any
detail here):

- You create a persisted, versioned **agent** (model, system prompt, tools, MCP servers, skills) and start **sessions**
  that reference it. Anthropic runs the agent loop; a container per session is the agent's workspace where bash, file and
  code tools run. The session streams events back.
- **Environments** set networking (`unrestricted`, or `limited` with `allowed_hosts` and package-manager access) and packages.
- **Vaults** hold credentials and substitute them at egress, so the sandbox holds a placeholder.
- Sessions can carry a **dollar budget** that pauses the session when reached.
- **Outcomes**: a separate grader iterates the agent against a rubric.
- **Multiagent**: a coordinator with subagents in separate threads sharing one container, plus dynamic workflows that fan work
  out to many agents in phases.
- **Scheduled deployments** start sessions on a cron schedule.
- **Self-hosted sandboxes**: the loop stays on Anthropic's side but tool execution runs in your container.
- Billing is token cost plus session runtime; session history is kept until deleted. It is not available on Bedrock,
  Vertex or Foundry, and the documentation says it is not eligible for zero data retention or HIPAA.

### How it differs from what we run

Today the agent is the Claude Code CLI pinned in our own container, with our own proxy, run tokens, egress allowlist and
patch capture. With Managed Agents the loop and the container are Anthropic's (or the container is ours, with
self-hosted sandboxes). The verification plane, the gate, the publisher and the event log would not change: they never trust
the agent. What would change is how an agent is started, how its output is collected and how its spend is capped.

### Where it could fit

An `AgentRunner` (`src/agents/runner.ts`) is the only way the orchestrator reaches a model. A `ManagedAgentRunner` would
implement `plan`, `code`, `review` and `discover` with sessions: one agent definition per role built from the existing
briefs and playbooks, an environment with limited networking and the repo mounted, outputs read back, the session id stored
in the log under the step key so a restart finds it, and the session budget mapped to the per-ticket cap.

Gains: no Docker needed for agents (the plane still needs it), concurrency limited by account rate limits rather than our
VM, versioned agent configs, built-in outcome grading, and hosted fan-out for research-heavy work.
Costs and risks: beta; code and history leave our machine into hosted sessions; runtime billing on top of tokens; less control
over the Claude Code version and hooks; a different trust model for credentials; and Bedrock cannot be combined with it.

### Spike before any design

1. Run FAC-3's ticket through a managed session with the same brief and compare cost, time and patch with the Docker run.
2. Confirm how outputs and the patch are retrieved, how the repo is provided, and what a session costs for a 5-minute task.
3. Confirm the security properties we rely on: nothing but the repo clone is visible, sealed cases and the state directory are
   never provided, egress is limited to what the task needs.

Decision after the spike: adopt for the agent roles only, adopt for research and documentation fan-out only, or not at all.

## Fleets and swarms

Three different things share the name:

1. **A fleet of ticket workers** (parallel tickets). This is level 3 or 4. It raises throughput only. The limit that matters
   first is your review time, since you review every PR, and model spend.
2. **Fan-out within one ticket.** The plan already splits work per repo. A true swarm, several coders per task, helps only on
   work that splits cleanly and costs more per ticket.
3. **Best-of-N.** Generate N candidate patches, verify each with the plane, keep one that passes. This suits the factory
   unusually well because the gate is deterministic. It is already on the roadmap ("selection among several candidates",
   Agent loop item 5). Use it as a retry for hard tickets, after a failed repair round, not as the default: N times the cost.

Hosted dynamic workflows (above) match the research-heavy cases best: building the primitive map for a large repo, reading
hundreds of files in parallel with cheaper workers, then combining.

## When to build what

- Level 1 now. Level 2 when a second repo is onboarded.
- Interfaces (`EventLog`, `BlobStore`, `Queue`, `SecretStore`) when the backtest baseline exists; they pay off on one VM too.
- Level 3 when the queue is regularly deeper than about four tickets for more than a few hours, or a repo needs its own
  isolation, whichever comes first.
- Level 4 only with an existing Kubernetes platform and a reason to avoid VMs.
- The Managed Agents spike after the real-model backtest, so there is a cost and quality baseline to compare with.
- Best-of-N after the backtest shows how often a first attempt fails.

## Open questions

- Which of Managed Agents' properties survive our charter (agents only ever see code and synthetic data)?
- What is the real cost of a cold worker (image pull, mirror fetch) against the 4.5-minute run?
- Is the review queue, not machine count, the real bottleneck? (Probably yes at current volume.)
