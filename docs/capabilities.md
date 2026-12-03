# What the factory can do, and how much of it is proven

The full tables that used to sit in the README. For a short version see the [README](../README.md); for the record of real runs see [pilots.md](pilots.md) and [roadmap.md](roadmap.md).

## What it does

| Kind of work | How it is started | How it is checked |
|---|---|---|
| Bug fix | A ticket (file, or Jira key) | Reproduced on the base commit, fixed on the candidate, L0 to L4, sealed cases |
| Feature | A ticket plus acceptance cases a person wrote (`acceptance/<TICKET>/`; `factory acceptance new` scaffolds them, `factory feature-ready` checks the ticket is ready) | Those cases laid over the candidate; the gate is flagged without them |
| UI work (Next.js, Tailwind, shadcn, Storybook) | A ticket labelled `ui`, with reference images (`factory design add`, image attachments on the Jira ticket, or a Figma link in the story, which needs `FIGMA_TOKEN`) | Component reuse rules, story and unit test required, every acceptance criterion tied to a test or story that exists, Storybook rendered offline and diffed against the reference |
| Reading from an MCP server (optional) | `factory mcp list` / `check [name]`; a catalogue in `<workspace>/mcp/servers.yaml`, approved by a person | The engine calls an approved server's allowlisted read-only tools on the host and puts a scrubbed, quoted summary in the investigator's and coder's brief (never the reviewer's). Agents get no MCP tool and no network. A source is a built-in adapter or an MCP server (MCP is optional). An agent may *ask* (`dataRequests`); the engine decides, asks you first for sources set to `approval: owner`, and gives the same role one extra round. Nothing is enabled by default; see `mcp/README.md` |
| New component | `factory component new <spec.yaml>` (the ticket carries the `component` playbook) | Your hidden acceptance tests laid over the candidate; the agent builds to your interface, adds no dependency and no CI |
| Security fix | A `security-bump` ticket, or the vulnerability trigger (off by default) | Manifest-only patch; the plane scans base and candidate |
| Migration | A campaign: draft plan (a ticket labelled `playbook:migration` proposes one for a code migration), your approval, one ticket per step | Invariant commands between steps; an irreversible step must be rehearsed on your synthetic seed (`commands.rehearse`, no network) before a person does it, and is then left to you |
| Unused code and packages (JS/TS first) | `commands.unused` in the repo's service-map entry (knip; `factory onboard` suggests it) | Advisory. Run on the base and the candidate, it flags only what the change introduced: a package nothing imports, an import `package.json` does not list, a guard-named export nothing calls, a file nothing imports; and on a bump, a vulnerable package the code never uses (remove it, do not upgrade). A command that could not run is flagged `unused-not-run`, never clean |
| Weaknesses in the code itself (SAST, no account needed) | `commands.sast` in the repo's service-map entry (Semgrep OSS; `factory onboard` suggests it). A tool image can be named in `verification.sast.image` | Advisory. Run on the base and the candidate, it flags only a finding the change introduced, by rule and file and never by line number, with at most five listed. A run that fails is `sast-not-run`, never clean. The runbook section "Code scanning and the Snyk question" says what each free tool covers compared with Snyk |
| Security audit | A ticket labelled `playbook:security-audit` | Read-only. The findings (file, line, severity, why, how a test could show it) become draft `security-fix` tickets that wait for your approval; a secret is reported by place and kind, never copied |
| Security fix in the code | A ticket labelled `security-fix` (or `playbook:security-fix`) | Exploit first: a synthetic-data test that fails on the base and passes on the candidate. Any patch that adds a credential-shaped string is rejected before verification |
| Migration | A campaign: draft plan, your approval, one ticket per step | Invariant commands between steps; irreversible steps are left to you |
| Self-started work | `service.triggers`: scheduled `maintain`, vulnerability scans, alert inbox, labelled backlog | Everything it files for itself waits for `factory queue approve` |
| Documenting a repo | A ticket labelled `playbook:primitive-map` | One page per primitive, a `primitives.yaml` map and draft ADRs. The plane checks that every file, line, route and function the pages name exists; the pages say what is inferred |
| Performance issue | A ticket labelled `playbook:perf-issue` | A test that asserts an exact measure (queries made, rows touched) failing before and passing after; the plane does not time anything |

## Status: what is real and what is untested

| Part | State |
|---|---|
| Orchestrator, event log, plan DAG, budgets, patch validation, evidence manifest, PR rendering | Working, unit-tested (see `pnpm verify`) and used by real runs |
| Verification plane (L0 to L4, reproduction grading, fake-green scan, sealed cases, browser journeys, design comparison, documentation fact check) | Working in Docker; `factory selftest` exercises the gate (57 scenarios, all pass). Independent stacks run in parallel and L3 shares L4's boot |
| Agent sandbox (Docker, `claude -p`, egress allowlist, key-holding model proxy) | **Run with a real model**: real tickets on a private pilot repo through the Docker runner, with real Jira and real GitHub (record in [docs/pilots.md](docs/pilots.md)). Limits checked by `factory doctor --sandbox` |
| Real tickets so far | The record on the pilot and the test bed is in [docs/pilots.md](docs/pilots.md): how many tickets reached a pull request, what a ticket costs, the owner's merge rate (`factory outcomes`), and the engine bugs real use found. No backtest has run, so the false-green rate is unmeasured |
| Service (`factory serve`): durable queue, leases, schedules, triggers, kill switch, ask-and-wait | Built and unit-tested; not yet run unattended as a supervised long-lived process. The Jira label trigger has not been used: every real ticket was started with `factory run`; `run` and `resume` take the owner's Jira answer themselves |
| Campaigns, component creation, dependency bumps, UI path | Built; shown on samples and with handoff runs, not yet with a real model |
| Jira intake, GitHub code host | **Run for real** against a scratch Jira project and a private repo (intake, branch push, draft PR, commit status, ticket comment). The label trigger and comment ownership are covered only by fakes; answers are read by `run`, `resume` and `serve` |
| Operations: alerting, `factory health`, signed webhook receiver, keychain secrets, scheduled `learn`, `knowledge`, `backup` | Built and unit-tested against fakes; never run against a real alert channel (Slack is not set up yet) or webhook sender. Secrets in the keychain are in use |
| Memory: outcomes, scrubbed trajectories, owner notes (with expiry), derived repo knowledge, relevance-ranked recall, backup and restore | Built and unit-tested |
| Observability: `factory trace`, `watch`, `summary` | Working; run on the real history |
| Primitive map, system recap in every PR, readable PR descriptions | Working. The first maps (primitives, invariants and draft ADRs) were written for the pilot and the test bed and reviewed by the owner |
| Agent Skills for the investigator and coder (opt in with `agent.skills.enabled`, reviewer excluded): loader with strict validation, pstack and Matt Pocock skills pinned by hash, skills generated from the briefs and playbooks, read-only delivery, `factory skills`, selftest `agent-skills-delivered` | Built and unit-tested; the delivery is checked in a real container by a scripted agent. **Not yet run with a real model**: whether Claude Code in `claude -p` picks them up and whether they change results is untested. Off by default. See `skills/README.md` |
| Hardening from two independent code reviews | Most findings fixed and checked against real Docker; the open ones are in `docs/reference.md`, "Known limits" |
| Not built | staging (L5), auto-merge (off by design), a trusted harness separate from candidate code for hidden tests, and anything beyond one machine ([proposal](docs/proposals/0003-scaling-hosting-and-fleets.md)) |

The record of real tickets is in [pilots.md](pilots.md). No backtest has run, so nothing is earned autonomy yet.
