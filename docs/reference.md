# Reference: commands, layout, workspaces and limits

Lookup tables. Start with the [README](../README.md).

## Commands

`pnpm factory help` lists them. The ones you will use most:

| Command | What it does |
|---|---|
| `run <ticket.json>` / `resume <ID>` | Drive a ticket to a draft PR set. With the Jira tracker, `run <KEY>` |
| `status [ID]` | State rebuilt from the event log: phase, spend, evidence, PRs |
| `trace <ID> [--verbose]` | A readable account of one ticket: events with gaps, each agent action, every check with its time, cost |
| `watch <ID> [--once]` | Follow a running ticket live: events, agent actions, the checks the plane starts |
| `summary [ID] [--since DATE] [--json]` | Cost by role and model, where the time goes, how tickets ended and why they stopped, recurring flags |
| `primitives <repo> [--json]` | The repo skeleton (routes, tables, scripts, pages, import hubs) that a primitive-map ticket starts from |
| `playbooks [--choices]` | List the playbooks and which are active; `--choices` compares, per ticket, the agent's choice with the old label-or-kind rule |
| `verify <ID>` | Re-run the plane on a ticket's latest commits, under the same policy `run` used. Also `verify --request <file>` (what CI passes) |
| `serve [--once]` | Long-lived service: queue, schedules, triggers, webhook receiver. One per workspace (a lock refuses a second) |
| `queue [add|approve|reject|release]` | Show or change the job queue |
| `halt` / `unhalt` (`--all`) | The kill switch |
| `health [--alert]` | Exit 1 if `serve` is not running or has stalled |
| `secrets list|set|remove` | Tokens in the macOS keychain |
| `setup [--yes] [--non-interactive] [--figma]` | One guided command for a new machine. Checks the tools, creates your defaults file, asks where tickets live, stores the tokens you need, and offers `factory init` for the repository you are in. Safe to run again. `--yes` keeps the defaults. `--figma` also asks for the Figma token |
| `config show [key] [--where] [--json]` | The settings in effect. With `--where`, the file each value came from |
| `config set <key> <value> [--global]` | Set one key after checking the whole result. Writes the workspace file, or your defaults with `--global` |
| `config unset <key> [--global]`, `config edit [--global]` | Remove a key, or open the file in `$EDITOR` and check it afterwards |
| `memory [list|prune]`, `remember`, `knowledge`, `learn` | Notes, expiry, derived repo summaries, lessons proposed from your PR reviews |
| `backup`, `restore` | Consistent backup of the event log, queue and memory, with checksums |
| `init [--name N] [--workspace DIR] [--no-check]` | Run inside a git repository. Creates its workspace, registers it in `~/.factory/projects.yaml`, adds it to the service map, and checks its commands. Writes nothing into the repository |
| `add <path or owner/name> [--no-check] [--force]` | Clone a repository if needed, check its commands in a container, and add it to the current workspace's service map |
| `defaults [init]` | Show or create `~/.factory/defaults.yaml`, the settings every workspace on the machine shares. When `FACTORY_HOME` is set the file is `defaults.yaml` in that folder, and `FACTORY_DEFAULTS` names any other file |
| `onboard <repo> [--check] [--write]` | Propose a repo's service-map entry; `--check` runs it on a clone of the committed HEAD |
| `campaign`, `component new`, `design add` | Multi-step changes, new components, reference images |
| `discover <repo> [--no-sealed-draft]` | Propose a profile and journeys for a repo. With a level 4 stack it also drafts hidden cases into a quarantine |
| `sealed list [repo]` / `draft <repo>` / `show <repo>` | Counts of live and drafted hidden cases; draft without discover; read the drafts, each marked with what the base run said |
| `sealed approve <repo> [--case N,N] [--force]` / `reject <repo> [--case N,N]` | Make drafts live (a draft that did not pass on the current code needs `--force`) or delete them |
| `mergeable <ID>` | Check both keys on every PR, for the exact commits the plane verified |
| `selftest` | Test the gate with known patches |
| `backtest` | Replay `backtest/cases.yaml` and score against the go/no-go table |
| `doctor [--stack] [--sandbox]` | Environment checks; boot the stack twice from empty; probe the sandbox from inside |
| `gc` | Remove Docker images, volumes, proxies and networks the factory created |

## Layout

```
src/orchestrator.ts        the loop
src/log/                   append-only event log, state rebuild
src/plan/                  plan schema, dependency waves
src/agents/                AgentRunner interface, docker and fake runners, briefs
src/sandbox/               container launcher, patch validation
src/budget/                limits and receipts
src/verify/                the plane: ladder, evidence and gate, fake-green scan, Docker helpers; `plane.ts` only sequences
src/verify/levels/         one module per level or group (static, unit, advisory, repro, newtests, contracts, stack) and the run they share
src/verify/check-runner.ts runs a command in a repo's container and says what a failure of it means
src/prset/                 code host interface, local stand-in, GitHub adapter, PR rendering
src/intake/                tracker interface, file stand-in, Jira adapter
src/service/               queue, leases, serve loop, triggers, halt
src/campaign/              multi-step migrations with checkpoints
src/security/              dependency scan and bump rules
src/design/                design bundle, component library index, image diff
src/memory/                outcomes, trajectories, owner notes, repo knowledge, backup and restore
src/primitives/            repo skeleton, primitive map, system recap, documentation fact check
src/trace.ts, watch.ts, summary.ts   one ticket's account, a live view, and all tickets together
src/onboard.ts, discover.ts, maintain.ts, component.ts   adding repos, profiles, components
playbooks/                 how agents approach each kind of work (bug-fix, feature, ui-feature, primitive-map, ...)
docs/                      roadmap, glossary, runbook, proposals, reviews
src/backtest/              replay harness and report
docker/                    agent image, verification toolchain image, journey (browser) image, egress and model proxies
stack/                     the base compose file: network, journey runner, spec mock
verification/              the journey runner and the verify.yml template
fixtures/                  the demo: two fixture apps, bug variants, ticket, canned plan, and the demo workspace
fixtures/workspace/        a complete example workspace (service map, stack, journeys, sealed cases)
backtest/cases.yaml        closed bugs to replay
```

## Workspaces: reference

The step-by-step setup is above; this section keeps the detail.

The factory is an engine plus a **workspace**. The engine (this repo) contains no project's files and can be shared.
A workspace is a separate folder, ideally its own private repo, holding everything about one group of projects:

```
my-workspace/
  factory.config.yaml      budgets, models, adapters, protected paths (replaces the engine defaults)
  service-map.yaml         which repos, how to check each, who calls whom (paths relative to the workspace)
  verification/profiles/   how to run and what features each repo has
  verification/journeys/   everyday journeys
  sealed/                  hidden acceptance cases, one folder per repo or stack; sealed/proposed/ holds drafts
  stack/                   compose.yaml (merged over the engine's base), dockerfiles/, seed/
  .factory/                state, logs, evidence (git-ignored)
```

Create one and point the engine at it:

```
factory init-workspace ~/work/my-workspace
factory --workspace ~/work/my-workspace doctor          # or export FACTORY_WORKSPACE=~/work/my-workspace
```

Separate groups of projects, or separate organisations, each get their own workspace; nothing is shared except the
engine. Without a workspace the engine uses `fixtures/workspace`, the demo that `factory selftest` and
`factory run` use. Paths in a workspace's compose file must use `${FACTORY_WORKSPACE_DIR}` (the plane sets it).

1. Add each repo to the workspace's `service-map.yaml`: clone path, verify commands, which repos it consumes, how its
   contract is generated and checked.
2. Give each a Dockerfile under `stack/dockerfiles/` and a service in `stack/compose.yaml`. Keep the network internal.
   Stub third-party APIs. Write the synthetic seed. This is the long pole; `factory doctor --stack` is the exit test.
3. Run `factory discover <repo>` to propose a profile and journeys, review them, copy them in. It also drafts hidden cases
   into `sealed/proposed/<repo>/`. Read them with `factory sealed show <repo>` and approve the ones that state a product
   promise you would not want an agent to break.
4. Add toolchains your repos need to `docker/agent/Dockerfile`, `docker/verify/Dockerfile` and (for a new language)
   `docker/<toolchain>/`, and their registries to `docker/egress/squid.conf`. These are engine files.
5. Add 10 to 20 closed bugs to `backtest/cases.yaml` and run `factory backtest` before any live ticket.
6. Switch the adapters in the workspace's `factory.config.yaml` (see below) and enable `verification/verify.yml`.

### Model provider

By default the agents reach Claude with an Anthropic API key. To use Amazon Bedrock instead, set these in the workspace's `factory.config.yaml`. The how-to is in [setup](setup.md#use-amazon-bedrock-instead-of-an-anthropic-key).

| Setting | Meaning |
|---|---|
| `models.provider` | `anthropic` (default) or `bedrock`. |
| `models.bedrock.region` | The AWS region of the Bedrock endpoint, such as `us-east-1`. Required when the provider is `bedrock`. |
| `models.bedrock.modelIds` | A map from each model name in `models` to the Bedrock model id or inference profile id that serves it. Every role's model needs an entry. |
| `models.bedrock.profile` | Optional. An AWS profile name. The factory asks the `aws` CLI for short-lived credentials for it, which works after `aws sso login`. |

The `pricing` table stays keyed by the model names in `models`, so cost caps work the same way. Check that the prices match what Bedrock charges you.

### Jira and GitHub

```yaml
# <workspace>/factory.config.yaml
adapters:
  tracker: jira
  codehost: github
  jiraBaseUrl: https://your-site.atlassian.net
  jiraOwners: ["<your Jira account id>"]   # only labels and comments from these accounts count
```

```yaml
# <workspace>/service-map.yaml, per repo
api:
  path: ../clones/orders-api      # a local clone is still used for base commits in doctor and backtest
  github: your-org/orders-api
```

Credentials come from the environment: `JIRA_EMAIL` and `JIRA_API_TOKEN` for a
Jira user that can read and comment, and `GITHUB_TOKEN` for a GitHub App
installation or fine-grained token with Contents, Pull requests and Commit
statuses read/write on the service repos. `factory doctor` reports what is
missing. Then `factory run SHOP-123` reads the issue, and PRs are opened as
drafts on GitHub.

Both adapters are unit-tested against a fake HTTP layer, and have also run full tickets against a scratch Jira project and a private repo. Try a new setup
on a scratch repo and a test project first. Things to know and set up on GitHub:

- Your repo's own CI runs only where its workflows say. A workflow limited to `pull_request: branches: [main]` does not run on PRs the factory opens against
  another base such as an integration branch, so those PRs show only the factory's status.
- The factory posts its verdict as the commit status `factory/verification`. GitHub's status API has no neutral state, so a **flagged** result (a person must look) is
  posted as failure so that branch protection can block it. A red mark there can mean "needs you", not "broken"; the PR description says which.

- A ruleset that limits the factory's credential to `factory/*` branches. The
  adapter refuses other branches too, but the server is the one that counts.
- Branch protection that requires the `factory/verification` status and one
  approving review, with stale approvals dismissed on new commits.
- The factory never approves and never merges. `factory mergeable <ID>` reads
  the status and reviews for each PR's exact head commit.
- By default the orchestrator's credential sets the `factory/verification`
  status. For a stricter split, have `verify.yml` set it with its own token and
  drop the Commit statuses permission from the factory's.

`factory selftest` and `factory backtest` always use the local stand-ins, so
neither can push to GitHub or comment on a real ticket.

## Limits worth knowing

- Two independent code reviews found 22 and then 15 more issues. Most are fixed. The open ones that matter most before unattended use: hidden tests still run in the same container as the candidate's own test configuration (a counts-only result, but the candidate can read them), a flagged candidate still reaches your repo (on `factory/flagged/<ticket>`, where your own push workflows can run; `factory doctor` names the ones that would, and the runbook shows how to exclude that namespace), and GitHub's merge call does not bind the base branch tip. `docs/runbook.md` says what to do when something needs a person.

- The plane runs agent-written code (tests, the built services) in containers
  on this machine with ordinary outbound network during install and build.
  They hold no secrets, but on a shared host move the plane to ephemeral CI
  runners, which is what `verify.yml` is for.
- The fake-green scan is a heuristic over the diff. It catches deleted tests,
  skip markers, fewer assertions and test-script edits. It does not catch a
  mock that returns what the fix expects; the stack levels and sealed cases
  are the defence there.
- The OpenAPI breaking-change check is a small built-in diff, not oasdiff, and
  the spec mock is a small built-in server, not Prism. Both cover the fixture
  and are easy to swap.
- Browser journeys cover open, click, fill and what is visible. There is no
  file upload, drag, multi-tab or network stubbing, and no Playwright trace,
  only a screenshot on failure. Agents cannot run a browser; they learn about
  a browser failure from the plane's feedback in a repair round.
- The mid-run budget stop relies on the `pricing` table and on usage figures
  in Claude Code's stream. If either is wrong the stop is early or late; the
  between-runs check on reported cost still holds.
- Verification results are cached by git tree hash plus the factory-owned
  inputs, so identical content is not re-verified. `--no-cache` turns it off.
- The local code host and file tracker are stand-ins. Identity on `factory approve`
  is whatever name you type; on GitHub the approval key is a real review.
- Real use is small: six tickets, all started by hand on one repo, with no backtest. Nothing here is autonomous. The Jira label trigger and `serve` under supervision have not been tried.
- A documentation ticket's fact check shows that every file, line, route and function a page names exists, not that the page explains it correctly. The independent reviewer caught four such slips in the first map. The pages mark what they inferred, and a person has to read them.
- The agent sandbox has Python 3.11; the verification image has 3.12 and is the one that counts. The sandbox's writable disks are in memory (`agent.tmpSize`, `agent.homeSize`, 768 MB each), so a large dependency install counts against `agent.memory`.
- One machine only. Running a ticket per machine or per pod, or using Anthropic's hosted agents, is a proposal, not built.
- One `serve` per workspace (a lock file with the pid refuses a second). The SQLite log is safe against duplicate
  steps, but nothing coordinates two orchestrators run by hand on the same ticket.
