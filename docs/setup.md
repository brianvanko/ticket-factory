# Setup, configuration and deployment

Step by step, on one Mac or Linux box with Docker. The README has the three-command version.

The factory runs on one Mac (or Linux box) with Docker. Do the steps in order; each ends with a check.

### 1. Prerequisites

- Node 22 or newer, pnpm 10, git, Docker with Compose v2.
- Docker needs at least 4 GB of memory and 12 GB of disk. The factory's images (agent, toolchain, browser) take about 2 GB
  and are built on first use; one verification needs about 2 GB more.
- For real agents: an `ANTHROPIC_API_KEY`, or access to Amazon Bedrock (see "Use Amazon Bedrock instead of an Anthropic key" below). For Jira and GitHub: tokens, below.

### 2. Install the engine and check it

The quickest way is the install script. It checks Node and git, turns pnpm on if it is missing, puts the engine in `~/.factory/engine`, links the `factory` command into `~/.local/bin`, and runs `factory setup`. It uses no sudo and is safe to run again. Add `--dry-run` to see each step without running it.

```sh
curl -fsSL https://raw.githubusercontent.com/brianvanko/ticket-factory/main/scripts/install.sh | sh
```

`factory setup` checks Node, pnpm, git, Docker, and Compose, and says how to fix each miss. It creates your shared settings file, asks where your tickets live, and asks for each token the settings need. It shows where to get each token, reads it without echoing it, and stores it in the keychain. With no terminal, or with `--non-interactive`, it only reports what is missing.

To install by hand instead:

```sh
git clone https://github.com/brianvanko/ticket-factory.git && cd factory
pnpm install
pnpm link --global          # puts the `factory` command on your PATH, so you can run it in any project
pnpm verify                 # typecheck, lint, unit tests; no Docker needed
factory fixtures            # build the two demo repos under .factory/fixtures
factory doctor              # environment checks (Docker, Compose, git, node)
factory selftest            # known good and bad patches through the gate; no model spend
```

This guide writes `factory` for the command. Without `pnpm link --global`, run `pnpm factory` from the engine folder instead.

`selftest` passing means the gate and the plane work on this machine. Do not go on until it does.

### 3. Try the loop with canned agent output (no key)

```sh
pnpm factory run fixtures/tickets/BUG-1.json --runner fake:human-fix
pnpm factory status BUG-1
pnpm factory mergeable BUG-1                       # not yet: no human approval
pnpm factory approve api 1 --as you && pnpm factory approve web 1 --as you
pnpm factory mergeable BUG-1
```

State lives in `.factory/`. A ticket that has already run is resumed, not restarted; delete `.factory/events.db` or use a new
id to start over.

### 4. Create a workspace for your repos

The engine holds no project's files. A **workspace** is a separate folder, ideally a private git repo, for one group of repos. It keeps your settings, hidden test cases and run history out of your repositories.

For one repository, go to it and run `factory init`. It creates the workspace under `~/.factory/workspaces`, registers the repository, and adds it to the service map. From then on, `factory` commands run inside that repository use its workspace. The registry is `~/.factory/projects.yaml`.

```sh
cd my-project
factory init
```

The engine picks a workspace in this order: the `--workspace` flag, the `FACTORY_WORKSPACE` variable, the registry entry for the repository around the current folder, then the built-in demo.

For several repositories that call each other, create one workspace yourself.

```sh
factory init-workspace ~/work/my-workspace
export FACTORY_WORKSPACE=~/work/my-workspace      # or pass --workspace <dir> to every command
```

```
my-workspace/
  factory.config.yaml      budgets, models, adapters, triggers (replaces the engine defaults)
  service-map.yaml         which repos, how to check each, who calls whom
  verification/profiles/   how to run each repo and what features it has
  verification/journeys/   everyday journeys
  sealed/                  hidden acceptance cases (agents never read these); sealed/proposed/ holds drafts waiting for you
  acceptance/<TICKET>/     a person's acceptance cases for a feature ticket
  designs/<TICKET>/        reference images for a UI ticket
  stack/                   compose.yaml merged over the engine's, dockerfiles, synthetic seed
  memory/<repo>.md         notes you wrote (optionally with an owner and an expiry); agents read them as background
  memory/<repo>.knowledge.md  the engine's summary of the repo (`factory knowledge`); agents read it as background
  .factory/                state, logs, evidence (git-ignored)
```

### 5. Add each repo

Let the factory propose the entry, then read it:

```sh
pnpm factory onboard ~/code/my-repo --check           # --check runs the commands in a container to see if they work
pnpm factory onboard ~/code/my-repo --write           # adds the entry to service-map.yaml
```

`onboard` detects Node, Python, Go and Rust repos. What has been shown, on the small fixture repos in `fixtures/pylib`,
`fixtures/golib` and `fixtures/rustlib` and the Node demo, through `factory selftest` against real Docker:

| Ecosystem | Toolchain image | `onboard --check` | Gate at L0, L1 (new test fails on base, passes on candidate) | Owner's hidden tests run by name | L2 to L4 |
|---|---|---|---|---|---|
| Node (pnpm) | shared `verify` image | yes | yes | yes (vitest, jest, node --test) | yes, on the demo stack |
| Python (pytest) | `docker/python` | yes | yes (`python-human-fix`) | yes (`python-acceptance`); a skipped or never-collected test does not count | needs a stack and journeys of its own; not shown |
| Go (`go test`) | `docker/go` | yes | yes (`go-human-fix`) | yes (`go-acceptance`), by package and by test function; a `TestMain` that exits early or a `t.Skip` does not count | not shown |
| Rust (`cargo test`) | `docker/rust` (pinned `rust:1.100.0-slim-bookworm`, with rustfmt and clippy) | yes | yes (`rust-human-fix`, and `rust-noop` and `rust-weakened-test` are flagged) | yes (`rust-acceptance`), by `cargo test --test name`, read from the file's own result line | not shown |

**Rust: put tests in `tests/`.** The plane names a test file to the runner and reads that file's own `Running tests/name.rs` and
`test result:` lines, so a new test in `tests/name.rs` can be shown failing on the base commit and passing on the candidate. A
test inside a source file (`#[cfg(test)]`) runs under `cargo test` at level 1, but cargo reports it once per crate under names that
do not name the file, so the plane cannot show it failing on the base: for such a file the answer is "not determinable", never
"passed". For that reason `onboard` treats only `tests/**/*.rs` as test files. A workspace of several crates needs its own
`testFiles` command (`onboard` writes one for a crate at the repo root). A repo whose `testFiles` is a plain `cargo test` keeps the old
whole-suite behaviour, because cargo would read file paths as name filters and run nothing. `cargo fmt --check` and `cargo clippy` are in the image;
`onboard` suggests them but does not choose them, because an existing crate that was never formatted would fail level 0.

**Known gap for Go and Rust: failures are compared by exit code.** When a level fails on the candidate, the plane runs the same
command on the base commit to tell a failure the change caused from one that was already there. It does that by comparing the
names of the failing tests, and it can read names from pytest, vitest and jest output only. From `go test` and `cargo test` it reads
none, so for those two it compares exit codes, and the check says so ("failing tests could not be compared by name"). The effect: if
the base is already red in one package, a new failure the change adds in another package looks the same as the old one. The gate
still fails (a failed level always fails it), but the label "red on the base too" can be wrong. `test/go-cargo-baseline-ids.test.ts`
records this with two expected-to-fail tests that will start failing when the formats are read. A second effect, shown by the
selftest scenario `go-baseline-red-other-package`: the reproduction (the new test failing on the base and passing on the candidate)
runs only when level 1 passes, so a fix in one package gets no reproduction (grade R0) while a different package is red on the
base, although the reproduction command runs only the fixed package. The two-package scenario `go-two-packages` shows that command
selecting by package.

A repo with no `stack` is checked at levels 0 to 2 and "not applicable" above. For bugs in such a repo the reproduction is the new
test failing on the base commit and passing on the candidate (R1); without a new test the bug is flagged (R0), not passed.

For a React repo with a component folder, `components.json` or
`.storybook`, it also proposes the `ui` block. Edit the entry by hand if needed. The fields you will touch most:

```yaml
# <workspace>/service-map.yaml
repos:
  my-ui:
    path: ../../code/my-ui
    defaultBranch: main
    service: my-ui
    consumes: []
    github: your-org/my-ui              # needed once codehost is github
    commands:
      install: npm ci
      l0: npm run typecheck && npm run build
      l1: npm test
      testFiles: npx vitest run
    ui:                                  # only for a component library
      componentDirs: [components, src/components]
      requireStories: true
      requireTests: true
      visual: { build: npm run build-storybook, outDir: storybook-static, passBelow: 0.02, failAbove: 0.1 }
```

A repo with no stack and no contract is verified to L1 and the plan's target is capped there. To reach L2 to L4, give the repo
a Dockerfile under `stack/dockerfiles/`, a service in `stack/compose.yaml` (keep the network internal, stub third-party APIs,
write a synthetic seed) and run `pnpm factory doctor --stack` (boots it twice from empty). Run `pnpm factory discover <repo>`
for a proposed profile and journeys; review them and copy them in. The same command drafts hidden cases into
`sealed/proposed/<repo>/`. Read them with `pnpm factory sealed show <repo>` and approve the ones that state a product promise an
agent must not break.

### 6. Configure

#### Where settings live

Settings come from three files. A higher file overrides a lower one, key by key.

| File | Whose | Use it for |
|---|---|---|
| The engine's `factory.config.yaml` | The engine | Built-in defaults. Never edit it. |
| `~/.factory/defaults.yaml` | You, on this machine | Settings every project shares: tracker, models, budgets, Jira site. On a server, where `FACTORY_HOME` is set, it is `defaults.yaml` in that folder. |
| `<workspace>/factory.config.yaml` | One project | Only what differs for that project. |

Run `factory config show --where` to see the settings in effect and the file each value came from. Change one with `factory config set <key> <value>`. It writes to the workspace file when a workspace applies and to your defaults with `--global`. It checks the whole result before it writes, so a bad value or an unknown key changes nothing. `factory config unset <key>` removes a key, and `factory config edit` opens the file in your editor.

#### The settings

The parts you set in `<workspace>/factory.config.yaml`:

```yaml
adapters:
  tracker: file            # file | jira
  codehost: local          # local | github
  jiraBaseUrl: https://your-site.atlassian.net
  jiraOwners: ["<your Jira account id>"]   # only labels and comments from these accounts count
models:
  investigator: claude-opus-5-5
  coder: claude-sonnet-5-5
  reviewer: claude-opus-5-5          # keep it different from the coder
budgets: { perTicketUsd: 5, dailyUsd: 50, maxConcurrentAgents: 2, unknownRunCostUsd: 1 }
verification: { repairRounds: 1 }
security:
  dependencyBumps: { enabled: false }   # off by default; turn it on only when you accept the risk
service:                                 # used by `factory serve`
  runner: docker                         # docker | handoff:<dir>
  concurrency: 1
  selfMadeMaxPerDay: 5
  waitingTimeoutHours: 72
  retro: true                            # write memory/proposed/retro-<TICKET>.md when a ticket finishes
  schedule:
    - { job: maintain, everyHours: 168 }
    - { job: learn, everyHours: 24 }     # GitHub only: quote your PR reviews into memory/proposed/
    - { job: knowledge, everyHours: 24 } # refresh memory/<repo>.knowledge.md when its inputs changed (no model)
    - { job: backup, everyHours: 24 }    # event log, queue, memory, patch blobs, evidence, workspace notes; checksummed; `doctor` flags a stale one
  backup:
    dir: /Volumes/Backup/factory         # default: <state>/backups. Use another disk.
    keep: 7
  alerts:                                # how it tells you something needs a person
    channels:
      - { type: macos }                  # a notification
      # - { type: command, command: /usr/local/bin/notify-me }   # gets FACTORY_ALERT_TITLE and FACTORY_ALERT_BODY
      # - { type: webhook }              # POSTs {"text": ...} to the https URL in the FACTORY_ALERT_WEBHOOK secret
    repeatHours: 6
    budgetWarnAt: 0.8
    stallSeconds: 300
  # webhook:                             # optional receiver for alert and Jira webhooks; see "Webhooks" below
  #   port: 8787
  triggers:
    - { type: vulnerability, everyHours: 24 }
    - { type: inbox }
    - { type: backlog, label: factory-ready, everyMinutes: 10 }
```

Environment variables (the factory never reads a key from a file in your repos). Any of the secret names below that is
not in the environment is read from the macOS keychain, so you can keep tokens out of shell profiles and plists:

```sh
factory secrets set ANTHROPIC_API_KEY      # prompts without echo; or pipe the value in on stdin
factory secrets list                       # names only, never values
factory secrets remove ANTHROPIC_API_KEY
```

| Variable | Used for |
|---|---|
| `ANTHROPIC_API_KEY` | Real agents. Stays on the host, inside the model proxy; the sandbox sees a signed, expiring run token that only the proxy accepts |
| `JIRA_EMAIL`, `JIRA_API_TOKEN` | Jira user that can read and comment (tracker `jira`) |
| `GITHUB_TOKEN` | GitHub App installation or fine-grained token: Contents, Pull requests, Commit statuses read/write on the service repos |
| `FACTORY_WEBHOOK_SECRET` | Signing key for the webhook receiver (at least 16 characters) |
| `FACTORY_ALERT_WEBHOOK` | https URL for the `webhook` alert channel |
| `FACTORY_WORKSPACE` | Default workspace folder |
| `FACTORY_HOME` | Where the global halt file lives (default `~/.factory`) |

`pnpm factory doctor` reports what is missing.

### Use Amazon Bedrock instead of an Anthropic key

You can reach Claude through Amazon Bedrock. The agent containers never hold an AWS credential. Only the model proxy does, as it holds the Anthropic key today. The proxy checks each agent's run token, keeps the same per-ticket and daily caps, and sends the request to Bedrock. It allows only the model ids you configure.

1. In the Bedrock console, enable access to the Claude models you want, in the region you will use. Note the model id or inference profile id of each.
2. Give the identity the factory will use permission to invoke them. The policy needs `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on the inference profile and foundation model ARNs of those models. The Claude Code [Amazon Bedrock page](https://code.claude.com/docs/en/amazon-bedrock) has an example policy.
3. Set the provider in `<workspace>/factory.config.yaml`. The ids below are examples. Use the ids your account lists.

   ```yaml
   models:
     provider: bedrock
     investigator: claude-opus-5-5
     coder: claude-sonnet-5-5
     reviewer: claude-opus-5-5
     bedrock:
       region: us-east-1
       profile: work                    # optional, see below
       modelIds:
         claude-opus-5-5: us.anthropic.claude-opus-5-5
         claude-sonnet-5-5: us.anthropic.claude-sonnet-5-5
   ```

4. Give the factory credentials. It looks for them in this order and uses the first it finds:
   1. `AWS_BEARER_TOKEN_BEDROCK`, a Bedrock API key.
   2. `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, with `AWS_SESSION_TOKEN` if you have one.
   3. The `aws` CLI, when `models.bedrock.profile` or `AWS_PROFILE` names a profile. This works after `aws sso login --profile NAME`. The factory asks for new credentials shortly before the old ones expire.
   4. The shared credentials file, `~/.aws/credentials`, for the named profile or `default`.
   5. With no profile named, the CLI's default chain. On a cloud VM this finds the instance role, so no key is needed there.

5. Check it:

   ```sh
   factory doctor              # shows the provider, the region, any missing model id, and where credentials were found
   factory doctor --sandbox    # proves the sandbox limits through the Bedrock proxy
   ```

   The credentials line names the source and never shows a value. A missing setting gets a one-line fix, such as `set models.bedrock.region` or `run aws sso login --profile work`.

Things to know:

- The Anthropic key is not needed under Bedrock, and the factory does not keep AWS credentials in the keychain. Use AWS's own credential chain.
- A signed-in SSO session that expires during a long run fails the next model call. Run `aws sso login` again and resume the ticket.
- Web search and fetch stay off for agents, as before.
- **What was tested:** the request signer against the public AWS test-suite vectors, the proxy against a fake Bedrock upstream, and the real Claude Code in the agent image through the proxy to that fake. **What was not:** a call to real Bedrock. Run `factory doctor --sandbox` and one small ticket with a low `--budget` first.

### 7. Set up GitHub and Jira (when you leave the stand-ins)

`factory setup` asks for each token and says where to get it. To store or replace one later, run `factory secrets set NAME`.

On GitHub:
- A ruleset limiting the factory's credential to `factory/*` branches (the adapter refuses other branches too, but the server is the one that counts).
- Branch protection requiring the `factory/verification` status and one approving review, with stale approvals dismissed on new commits.
- The factory never approves and never merges.

On Jira: a scratch project and a label (`factory`) to start. Both adapters have run full tickets against a scratch Jira project and a private repo; try any new setup on a scratch project first.

A fine-grained GitHub token limited to the service repos needs **Contents, Pull requests and Commit statuses, each read and write**. With Contents read-only the branch push is refused (403); without Commit statuses the last step fails after the PR is open. Leave every other permission off.

### 8. Prove the sandbox, then run a real ticket

```sh
export ANTHROPIC_API_KEY=...
pnpm factory doctor --sandbox                  # proves the sandbox limits from the inside
pnpm factory run TICKET-1 --budget 5           # a key with the jira tracker, or a ticket JSON path with the file tracker
pnpm factory status TICKET-1
pnpm factory watch TICKET-1                    # in another terminal: follow it live
pnpm factory trace TICKET-1                    # afterwards: a readable account of what happened and what it cost
```

Set `budgets.perTicketUsd` before the first run (the default is $5). A small bug fix has taken 4 to 5 minutes and $0.5 to $0.7; a ticket that documents a whole repo took about 12 minutes and $3.5, and two failed attempts at it cost $4 to $5 each before their engine bugs were fixed. `factory summary` shows where the money and the time went across all tickets.

Without a key you can still drive the pipeline: `--runner handoff:<dir>` writes each agent job to a folder, and a person or a
Claude Code session does the work. It is not sandboxed and is not a test of a real model.

For UI tickets, attach the reference first (PNG, JPEG or WebP, up to 10 images, 5 MB each) and put an "Acceptance criteria"
heading with bullets in the ticket description. With the Jira tracker, image attachments on a ticket labelled `ui` are
downloaded into `designs/<TICKET>/` at intake (checked by their bytes, from your Jira site only, credentials never sent to the
redirect host). With the file tracker, add them by hand:

```sh
pnpm factory design add UI-1 ~/Downloads/pricing-card.png --width 1280 --height 800
pnpm factory design show UI-1
```

The coder must name, for each numbered acceptance criterion, a test or a Storybook story that shows it. The plane opens the
candidate and checks that the named test or story exists; a criterion with none fails the gate and goes back to the coder, and
one the coder waives with a reason is flagged for you. This proves nothing is silently left out, not that the test is good.

Before relying on it, run `pnpm factory backtest` on 10 to 20 closed bugs listed in `backtest/cases.yaml`. This is what gates wider use.

### 9. Deploy as a long-lived service

`factory serve` works through each workspace's queue, re-queues tickets when you answer a question, adds scheduled and
triggered jobs, and writes `<state>/service.json` for monitoring. It is a process on the machine that runs it; there is no managed or cloud deployment. A Linux VM with Docker works with no change and is the better home for unattended use (no macOS folder restrictions). Container platforms with no Docker daemon do not work, and running each ticket on its own machine or pod needs a shareable state layer that is not built: see [the scaling proposal](docs/proposals/0003-scaling-hosting-and-fleets.md).

```sh
pnpm factory serve --once --workspace ~/work/my-workspace      # one pass, to check it
pnpm factory serve --workspace ~/work/my-workspace             # long-lived; repeat --workspace for several
```

To run it on a Linux machine or a cloud VM instead of a Mac (systemd, credentials from AWS Parameter Store or a secrets folder, a bootstrap script), see [docs/cloud.md](docs/cloud.md).

To keep it running across logins and crashes on a Mac, supervise it with launchd. Two things bit the first trial:

- **PATH must point at the Node you ran `pnpm install` with.** The SQLite module is compiled for that Node version. With a different
  one on PATH (`/opt/homebrew/bin/node` was v26 when the deps were built for v24) the service crashes on start with
  `NODE_MODULE_VERSION` errors. Use the output of `dirname $(which node)` from the shell where `pnpm install` worked.
- `factory doctor` prints both of these for your setup ("node for a supervisor" and "launchd and macOS folders").
- **macOS blocks launchd agents from `~/Desktop`, `~/Documents` and `~/Downloads`** ("Operation not permitted" on `bin/factory`).
  Keep the engine, the workspaces and the repos they point at in a folder outside those (for example `~/code`), or give
  `/bin/sh` and your Node Full Disk Access in System Settings > Privacy & Security. Until you do one of these, run it in a
  terminal or `tmux` session instead.

Save as `~/Library/LaunchAgents/com.factory.serve.plist` (edit the paths; put the key in the environment block or load it from
the keychain in a wrapper script):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.factory.serve</string>
  <key>ProgramArguments</key><array>
    <string>/Users/YOU/code/factory/bin/factory</string>
    <string>serve</string><string>--workspace</string><string>/Users/YOU/work/my-workspace</string>
  </array>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>ANTHROPIC_API_KEY</key><string>REPLACE_ME</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/Users/YOU/work/my-workspace/.factory/serve.log</string>
  <key>StandardErrorPath</key><string>/Users/YOU/work/my-workspace/.factory/serve.err</string>
</dict></plist>
```

```sh
launchctl load ~/Library/LaunchAgents/com.factory.serve.plist
launchctl list | grep factory
```

Under `serve` the whole path ran for real on the sample workspace: a ticket labelled `factory-ready` was picked up by the backlog
trigger, planned, coded, verified and left as a draft PR with no manual `run`. It was run from a terminal session, not for a
day under launchd (see the macOS note above). `service.json` is rewritten when a job starts and every 30 seconds while it
runs, so a monitor can tell a long job from a dead process. Central secrets and alerting are not built; check `service.json`
and the log yourself.

Alerts, health and webhooks:

- **Alerts.** With a channel configured, `serve` tells you when a job fails after its retries, when the day's spend passes
  `budgetWarnAt` of `budgets.dailyUsd`, when a tick throws, and when `learn` finds something. The same alert is not repeated
  for `repeatHours`. A channel that fails is logged to `<state>/alerts.log` and never stops the service.
- **Health.** A stalled or dead service cannot alert about itself, so run `factory health --alert` from a second, separate
  schedule (a launchd job with `StartInterval` 300, or cron). It exits 1 if the status file is older than `stallSeconds` or
  the process is gone, and alerts through the same channels.
- **Webhooks.** Set `service.webhook.port` and a `FACTORY_WEBHOOK_SECRET`. Two endpoints, both requiring an HMAC-SHA256
  signature of the exact body in `X-Factory-Signature` (or `X-Hub-Signature-256`) as `sha256=<hex>`: `POST /alert` with
  `{"title","body","source","repo"}` writes an alert into the workspace inbox (so it still waits for your approval), and
  `POST /jira` makes the service poll the labelled backlog now (the body is ignored). It listens on 127.0.0.1 by default,
  caps bodies at 64 KB and 30 requests a minute. Reach it from outside only through a tunnel or reverse proxy with TLS.

Day-to-day control:

| Need | Command |
|---|---|
| See the queue | `factory queue` |
| Approve or reject work the factory filed for itself | `factory queue approve <id>` / `reject <id>` |
| Answer a needs-info question (file tracker; with Jira, comment on the ticket) | `factory answer <ticket> <text>` |
| Stop everything now | `factory halt "reason" --all`; undo with `factory unhalt --all` |
| What it remembers | `factory memory`, `factory memory list`, `factory remember <repo> <text> [--expires 90d] [--owner you]` |
| Retire stale memory | `factory memory prune` shows expired notes and proposals older than `--proposal-days` (60); add `--apply` to remove them (notes go to `memory/pruned/`) |
| Standing summary of a repo | `factory knowledge [repo]` writes `memory/<repo>.knowledge.md` from the service map, the repo's files and how past tickets ended. It needs no model and is only rewritten when its inputs change |
| Back up and restore | `factory backup [--out dir]`; `factory restore <archive> [--force]`. An archive holds the log, queue, memory, the patch blobs and evidence manifests a resumed ticket reads, and the workspace's notes, and says what it leaves out (run logs, design bundles, the staging mirror, the code host). It is named by a stable workspace id, so workspaces can share a folder. Restore checks every checksum, refuses to overwrite a state folder that has data unless `--force` (which moves it aside), refuses while `serve` runs, and holds the running jobs of an old history-only archive for you |
| Is the service alive? | `factory health` (exit 1 if not; also the queue, the oldest wait for an answer, failures in 24 hours and today's spend); `factory health --alert` to be told |
| A supervisor unit for `serve` | `factory service print-unit --platform launchd\|systemd` prints one with this workspace and Node filled in and no credential (it only prints) |
| Learn from your reviews of its PRs (GitHub) | `factory learn` writes your comments, quoted, to `memory/proposed/<repo>.md`. Agents never read that folder; turn a line you agree with into a rule with `factory remember` |
| Prepare a feature ticket | `factory acceptance new <TICKET> [--from-explore]` makes `acceptance/<TICKET>/` with templates (`.example` files the plane does not read, so a ticket stays "no cases" until you write one); `--from-explore` adds the explorer's notes in `CANDIDATES.md`, as prompts and never as cases. `factory acceptance check <TICKET>` validates your cases without running anything (readable, asserts something, services and probes exist, no email addresses). `factory feature-ready <TICKET>` is one screen: ticket text, cases, profiles, budget. All three are read-only apart from `new`, which refuses to overwrite |
| Read a PR | The top of every PR is a plain answer in about 30 lines: kind and title, a summary, a Result block (what was fixed, hidden-case counts, the reviewer), at most three "Needs your eye" items, the requirements table and a compact checks table; detail is folded. The commit status is yellow ("Needs a human look (N): ...") when the proof is incomplete and red only when the gate failed (`prset.flaggedStatus`). A profile's `knownBrowserNoise` lists browser errors that are expected, so only others flag | Runbook, "Review a PR" |
| See what the browser did, in the PR | With `evidence.enabled`, one factory commit per PR adds `factory-evidence/<TICKET>/` (an index, screenshots, a GIF per journey; videos if they fit under `evidence.maxKb`); the PR text shows them inline. The head still counts as the verified commit because only that folder differs, checked from git. `factory evidence prune [--dry-run]` opens a draft PR that deletes the folders of finished tickets after `evidence.keepDays` (weekly, after your approval, under `serve`). Files leave the tree, not the git history |
| How good were the PRs? | `factory outcomes [--offline] [--workspace D ...]` asks the code host how each PR ended and prints the running score: merged as opened, merged after your edits, closed without merging, still open, and the merge rate of the ones you decided. `factory summary` and `factory status` show it too; `factory serve` refreshes it every 6 hours with a GitHub host (`service.outcomes.enabled`, or a `schedule` entry for `outcomes` to change the interval) |
| Is the ticket really done? | Every PR has a table, right under the headline, of what the ticket asked for (the investigator lists each ask as R-1, R-2 …) and what shows each one done. The plane decides, not the agent: **shown** only for a test the patch added that fails on the base and passes on the candidate, a reproduction journey, or your own acceptance cases that passed; *a change was made* for a file that was touched; *claimed only* when the coder pointed at something the plane could not confirm (a file the patch never changed); *not shown* when nothing maps to it. The headline reads `Passed verification. Requirements shown: 3 of 4.` The reviewer's per-requirement verdict is listed as an opinion. `verification.requireRequirementsShown: true` flags (never fails) a PR with an unshown requirement. See the runbook |
| When Docker misbehaves | A hung credential helper, a rate limit or a full disk no longer fails a ticket: the build or boot is retried, then the level is "not run: infrastructure" and the gate is flagged with a plain sentence; the service re-verifies it later at no agent cost and alerts you once if Docker stays broken. `factory doctor` checks the credential helper; `factory health` shows "docker seems hung". See the runbook, "When Docker misbehaves" |
| Look at tickets before building them | `factory explore <TICKET-ID...>` runs a read-only explorer over the tickets together, checks each place it cites exists, and posts one comment per ticket: `easy-call`, `needs-a-human` or `blocked`, with duplicates, the code it checked, what a change would touch and the open questions. The factory lowers an `easy-call` it cannot back up and never raises a tag. It changes, closes and starts nothing, and a ticket is explored again only when its text changes |
| Learn from a finished ticket | `factory retro <TICKET>` reads what the factory recorded (the log, the agents' actions, each round's evidence) and writes proposals to `memory/proposed/retro-<TICKET>.md`: a failed round that a check could have caught earlier, what the reviewer fixed that no check caught, flags, a long search before the first edit, a cold prompt cache. Fixed rules, no model, no cost. Agents never read the file; you turn a line into a check or into a rule with `factory remember` |
| Run a repo's tests on a real Postgres | Give the repo's service-map entry `commands.postgres` (the tests it skips without a database). After the unit tests pass, the plane starts an empty throwaway Postgres on a private network, runs the command against it, repeats it on the base commits if it fails, and removes it: check `P1:<repo>:postgres`. A failure caused by the change fails the gate; a database that cannot start is flagged `postgres-not-run`, never failed. See `docs/runbook.md` |
| Multi-step changes | `factory campaign list|show|approve|advance|rehearse` (an irreversible step with no `rehearse` is refused until you fix it or pass `--force`; a draft with a step that depends on a later one is refused until you fix it or pass `--force`; weaker plans only get warnings) |
| List a repo's known vulnerable dependencies | `factory scan <repo> [--json] [--osv] [--github-alerts]` (`--osv` also asks OSV-Scanner, `--github-alerts` reads Dependabot's open alerts; both are free, need no Snyk account, and are merged with the native scanners by advisory id) clones the default branch, finds every package manifest (up to three folders deep: a Python root, a nested Node dashboard, a Go module) and runs each ecosystem's audit tool in a container. Read-only: it files nothing and changes nothing. Exit 1 when any part could not be scanned. A repo can name its parts and how to scan them with `scan.targets` in its service-map entry |
| Clean up Docker resources | `factory gc` |

When something needs a person (a stuck job, a rotated key, a restore), follow `docs/runbook.md`.

### 10. Review and merge

Open the draft PRs. A PR reads top to bottom: the **verdict** (passed, needs your review, or failed) with a one-sentence summary; **what to look at** (the reasons a person is needed, and anything the reviewer saw outside the change, such as the same bug in code the ticket said to leave); **what changed** (files with line counts); a **system recap** when the repo has a primitive map (which primitives the change touches, how far, and a dependency diagram, all computed from the diff); a plain **checklist** of what was checked; and the reviewer's findings. The level table, check ids, the agent's intent and its own report are folded away below. The title ends in "passed", "needs review" or "failed". The evidence states the highest level reached, the reproduction grade, any flags and (for UI work) the design
comparison; the review bundle zip carries the logs and the reference, render and diff images. A `flagged` PR can never become
mergeable. `factory mergeable <ID>` checks both keys for each PR's exact head commit. You merge.
