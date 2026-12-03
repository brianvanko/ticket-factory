# Runbook

What to do when something needs a person. Every command is `factory <command>` (or `npx tsx src/cli.ts <command>` in the engine
folder), with `--workspace <dir>` or `FACTORY_WORKSPACE` set. Run commands from a terminal that has the same Node as the install
(`PATH=/opt/homebrew/opt/node@24/bin:$PATH`).

## Is it alive?

```sh
factory health            # exit 0: running and not stalled. exit 1: not running, or no heartbeat for a while
factory health --alert    # same, and tells you through the configured alert channels
factory queue             # every job and its status
factory status <TICKET>   # one ticket, rebuilt from the event log
cat <state>/service.json  # last heartbeat, current job, last error, job counts
```

`factory health` also prints the queue (how many jobs are waiting to run), the oldest wait for an answer from you, how many jobs
failed in the last 24 hours, and today's spend against `budgets.dailyUsd`. It only reads; it changes nothing.

A heartbeat older than `service.alerts.stallSeconds` (default 300) means the process is stuck or gone. Check `ps` for the `serve` pid in
`service.json`, then the log (launchd: the plist's `StandardOutPath`).

## What is it doing, and what has it done?

```sh
factory watch <TICKET>           # follows a running ticket live: events, each action an agent takes, each check the plane starts
factory watch <TICKET> --once    # prints what exists now and returns
factory trace <TICKET>           # the finished account of one ticket: timeline with gaps, agent actions, every check with its time, cost
factory trace <TICKET> --verbose # every agent action instead of the first 25
factory summary                  # across all tickets: cost by role and model, where the time goes, how tickets ended, recurring flags
factory summary --since 2026-11-29   # only tickets that started on or after a date (add --json for data)
```

`watch` ends by itself when the ticket reaches a final phase (done, gate-failed, needs-info, stopped); `--timeout <minutes>` makes
it stop waiting sooner. The time breakdown in `summary` uses medians, so one ticket that waited on a person does not skew it.

On a Linux machine or a cloud VM, run it under systemd and read the credentials from Parameter Store or a secrets folder: see
[cloud.md](cloud.md).

## How good are the PRs

There is no backtest for the pilot repo, so what you do with each PR is the measure. Each PR the factory opened ends in one of four
states: merged as opened, merged after you changed it (the head at merge time is not the commit the factory recorded), closed without
merging, or still open. A ticket with several PRs counts once, from all of them.

```sh
factory outcomes              # ask the code host about every PR not yet merged, record changes, print the score
factory outcomes --offline    # print the score from what is already recorded, ask nobody
factory outcomes --workspace A --workspace B   # one line each, and an overall line
factory summary               # the score is its last paragraph; `factory status` prints it too
```

The answers are kept as `pr-outcome` events in the log, one per change of state, so a PR that was closed and then reopened and merged
keeps both. They do not move a ticket's phase or its duration. With a GitHub host `factory serve` refreshes the score every 6 hours; set
`service.outcomes.enabled: false` to stop, or add a `schedule` entry `{ job: outcomes, everyHours: N }` to change the interval. It only
reads (one GET per PR that is not yet merged). Read the merge rate with care: it is your decisions, from a handful of PRs at first, and
a PR you leave open is not counted until you decide.

A PR whose top says "⚠ The reviewer asked for changes that were not applied" passed the gate and the independent reviewer still found
something: the review never changes the gate, so the warning is the only place it shows. The same words are in the commit status text.

## Stop everything now

```sh
factory halt "why"        # no new jobs; a running ticket stops at its next checkpoint
factory halt --all        # every workspace
factory unhalt            # undo (add --all for every workspace)
```

A plain `halt` writes a HALT file in the workspace's state folder; `--all` writes one in the factory home (`~/.factory`) and
stops every workspace on the machine. A halted service keeps running and polling; it just starts nothing. To stop the process:
`launchctl unload ~/Library/LaunchAgents/com.factory.serve.plist` or Ctrl-C in the terminal. It finishes the current job first.

## Keep it running (supervisor unit)

`factory service print-unit --platform launchd` (a Mac) or `--platform systemd` (Linux) prints a ready unit with this workspace,
this Node and `FACTORY_HOME` filled in. It only prints: save it yourself (`~/Library/LaunchAgents/com.factory.serve.plist`, or
`/etc/systemd/system/factory.service`) and load it. No credential is in a unit. The credentials come from the keychain, the
environment, a secrets folder or AWS Parameter Store when the service starts; only the places to look (`FACTORY_SECRETS_DIR`,
`FACTORY_SECRETS_SSM_PATH`, `AWS_REGION`) are copied in, when they are set. The Mac unit notes if the workspace or engine sit in
Desktop, Documents or Downloads, which macOS hides from launchd agents. See also `docs/cloud.md`.

## After a ticket finishes

When a ticket ends (a draft PR, a failed gate, a question, or a stop that is not a retry), the service writes
`memory/proposed/retro-<TICKET>.md` in the workspace, the same file `factory retro <TICKET>` writes. It reads only the event log and the
run folder, costs nothing, and agents never read it: you promote a line with `factory remember`. It is written once per ticket,
answer round and outcome. Turn it off with `service.retro: false`.

The service also alerts you (through the configured channels, once each, and not again after a restart) when a ticket fails the
gate, when a question has waited for your answer for more than 24 hours, and when a question is closed because nobody answered.

## Restart or resume

- Restart the service: stop it (above) and start it again. Jobs that were running are queued again at start-up, and every step
  already in the event log is reused, so nothing is done twice.
- Only one `serve` can run per workspace. The lock is held by the operating system (an exclusive SQLite lock on
  `<state>/service.lock.db`), so a second `serve` is refused ("another serve already runs this workspace") while the first is
  alive, and the lock disappears the moment the first process exits, however it exits. There is no stale lock to clean up.
  `<state>/service.lock` is only a note of the holder's pid. The same workspace named twice is served once.
- Stopping on purpose (`systemctl stop`, `launchctl unload`, Ctrl-C, a SIGTERM): a ticket that is running stops at its next
  checkpoint, goes back in the queue without a try counted against it, and the service exits. It does not wait for the ticket to
  finish, so a supervisor's stop timeout (300 seconds in the units below) is enough. After the restart the ticket continues from
  the event log. A job that was running when the process was killed is queued again with its try refunded too.
- One ticket: `factory resume <TICKET>`.
- A job stuck as `running` after a crash that restarted nothing: `factory queue release <id>`.

## A ticket needs you

| Queue status | Meaning | Do |
|---|---|---|
| `pending-approval` | The factory filed it for itself (maintenance, vulnerability) | `factory queue approve <id>` or `reject <id>` |
| `waiting` | The agent asked a question | Comment on the Jira ticket as an owner (`adapters.jiraOwners`), or `factory answer <TICKET> <text>` with the file tracker. It is closed after `service.waitingTimeoutHours` |
| `held` | Budget exhausted or the work is not enabled | Raise the budget or enable it, then `factory queue release <id>` |
| `held`, "changed after it was approved" | The Jira ticket's title, description, type, attachments or control labels changed after an owner added the work label. The factory commented on the ticket and alerted you | Read the change. If it is fine, remove the work label and add it again (as an owner); the factory sees the later approval and starts it. Otherwise leave it |
| `failed` | The gate failed or attempts ran out | Read the ticket comment and `status`; fix the ticket or the repo; queue it again |

## Branch namespaces and your CI

The factory publishes a candidate only after the gate has passed or flagged it, and only the exact commit that was verified:

| Gate | Branch it is published to | Meaning |
|---|---|---|
| pass | `factory/<TICKET>` | Full proof for this commit. A draft PR is opened. |
| flagged | `factory/flagged/<TICKET>` | The proof is incomplete (a weakened test, a console error, no acceptance cases). A draft PR is opened for a person to read; it can never be merged by the factory. |
| fail | nothing | A failed candidate stays in the factory's local staging area and never reaches the code host. |

GitHub needs a branch for a PR, so a flagged candidate does reach your repo. Pushing it triggers your repo's own `on: push`
workflows, which may hold secrets or deploy. Keep them off the flagged namespace:

```yaml
on:
  push:
    branches-ignore: ['factory/flagged/**']
```

(or list only the branches you mean, such as `branches: [main]`). `factory doctor` reads each local repo's
`.github/workflows` and names the files that would run for `factory/flagged/*`. It does not look at `pull_request_target` or
`workflow_run` triggers, or at workflows kept outside the repo; check those yourself. A GitHub ruleset that restricts the
factory's credential to `factory/*` is the server-side half of the same rule.

## Review a PR

A PR reads top to bottom as an answer, with the detail folded away. Everything above the first fold fits in about 30 lines:

1. **Title:** `[TICKET] <title> (<repo>) · <passed | needs review | failed>`, at most 100 characters (cut at a word). A campaign step is titled `Step N of M: <step> (<campaign id>)`, and the campaign's own text is one short line in the body. The first heading carries the kind of change (Bug fix, Security fix, Feature, Documentation, Migration, New component, Performance, Change) and a mark: green, yellow or red for the gate.
2. **One-line verdict:** `Merge-ready`, `Needs your eye (N things)` or `Failed`.
3. **What this does:** the plan's summary in at most four lines, then one line naming the files changed. If the reviewer asked for changes, or says a requirement is not met, a warning follows.
4. **Result:** at most five bullets: the gate in words, how the bug was reproduced, anything that failed or did not run, the hidden-case counts, for a security fix how many known vulnerabilities it fixed and added, how many requirements the plane showed, and the reviewer's verdict.
5. **Evidence**, never empty. For a change a person can see (a `ui` label, the design comparison, markup or style files, or a script in a components, pages, views or screens folder): at least one screenshot and one GIF or video of the changed screen, the GIFs inline with a `▶ video` link under each (below). If there is no screenshot or no recording, the section says `Evidence: none captured, and why: ...` (no journey ran, or journeys ran but no pictures were published, or none captured the changed screen) and "Needs your eye" gets `no screenshot or video of the changed screen`. For a change nobody can see in a browser it shows the proof that fits, read from the manifest: for a bug fixed by new tests, "the new tests fail on the base commit and pass on this branch" with the checks' counts; for a feature or chore, the checks' headline counts; for documentation, "No visible change". Nothing is invented.
6. **How to check it yourself** (never folded): numbered steps, each with the exact command or URL and what to expect. First the steps the coder wrote in `verifySteps` (else the investigator's): 3 to 8 plain steps, written with invented data, no secrets and no email addresses. A step that holds an email-looking or secret-looking string is left out and noted under "Technical details" (never repeated), and each step is cut at a word to 200 characters. Then a fixed block the engine adds from what it knows: the commands the plane ran for the repo, the journeys that ran, the hidden-case count, and for a bug fixed by new tests the command to run on the base commit and on the branch. With no agent steps only the fixed block is shown and "Needs your eye" says `no manual check steps were written`.
7. **Needs your eye:** at most five bullets, only what a person must decide or check. A failed infrastructure check, a requirement the reviewer says is not met, the reviewer's request for changes and anything the plane flagged each get their own bullet, in that order. All the requirements the plane simply could not show are ONE bullet ("30 of 30 requirements are not proven by a test the plane ran; the reviewer judged 3 of them met"), so they cannot bury the rest. "Nothing outstanding" when there is none. More than five: the rest are listed, one line per requirement, under "Technical details".

Folded below that, nothing removed: **what the ticket asked for** (the requirements table, with the count in its title; a cell is cut at a word, never in the middle of one), **How it was checked**, "Other things noticed", the reviewer's full notes, the list of files, "Technical details" (levels, check ids, raw flags, the full list of things to look at, what is not proven yet), where the change sits in the system, and the intent and the agent's own report.

What the top of a typical PR looks like:

```
## 👀 Migration: Add the pricing client generator (MIG1S1-3)

👀 **Needs your eye.** 2 things to look at, listed below.

Adds a stdlib-only generator and the generated pricing types. No client changes.

_This is step 1 of 3 of campaign MIG-1: Move the clients onto generated types._

**Changed 3 files** (+454 −0): `scripts/gen-client-types.ts`, ...

### Result
- Nothing failed, but the proof is incomplete: 2 things need a human look.
- 11 of 11 hidden cases passed.
- Reviewer: approved.

### Evidence: what the browser did
(GIF)  [▶ video](...)

### How to check it yourself

1. Run `npx tsx scripts/gen-client-types.ts spec.json out.ts`; it writes the types and exits 0.
2. Run `pnpm test` in web; it exits 0, as it did for the plane.
3. 11 of 11 hidden cases passed. They are sealed, so the count is what the plane recorded.

### Needs your eye
- The checks only got as far as unit tests; the plan aimed for full stack
- 29 of 30 requirements are not proven by a test the plane ran; the reviewer judged 29 of them met (listed in the table below).

▸ What the ticket asked for, and what shows it is done (1 of 30 shown by the plane)
▸ How it was checked
▸ Reviewer's notes ...
```

A `flagged` PR is a draft on purpose: a person must look at what "Needs your eye" says. The factory never merges; the integration branch is the only place it can land things, and only when autonomous integration is turned on (it is off).

### The `factory/verification` status

- **Passed:** green, "Verification passed for this commit".
- **Flagged:** yellow (`pending`), "Needs a human look (N): <the first thing>". Nothing failed; the proof is incomplete. `prset.flaggedStatus` in `factory.config.yaml` can make it `failure` (red) or `success` (green). Whatever the colour, `mergeable` and the autonomous merge read the text and never treat a flagged commit as passed.
- **Failed:** red.

### What no longer flags

- **Known vulnerabilities that remain after a security bump,** when the ticket named the advisories it targeted and the plane saw every one fixed and none introduced. The PR says how many remain elsewhere. A bump with no named advisory, a targeted advisory that was not fixed, a new vulnerability, or a part of the repo that could not be scanned still flags or fails.
- **Browser errors the profile lists as expected.** In `verification/profiles/<repo>/profile.yaml`:

  ```yaml
  knownBrowserNoise:
    - { status: 401, url: /api/me, why: the call that asks who is signed in, when nobody is }
    - { status: 404, url: /api/products/NOPE-1, why: a deliberately unknown item }
  ```

  A rule needs a `status`, a `url` (a part of the path) or a `text`, and a `why`. The browser's own "Failed to load resource ... status of 401" line is expected only when every `HTTP 401 <url>` for that status was listed. Matched errors show in the table as "expected, ignored: N"; any other error still flags. The everyday journeys do not run on the base commits, so the flag says plainly that the errors were not compared with the base.

## Jira: who counts, and what is pinned

- Only the account ids in `adapters.jiraOwners` count. A label starts work only if an owner added it and it is still there; a
  comment answers a question only if an owner wrote it. Control labels (`security-bump`, `advisory:*`, `ui`, `playbook:*`) are
  honoured only when an owner added them.
- When the backlog trigger queues a ticket it pins what the owner approved. If the ticket differs when the work starts, the
  job is held (see the table above).
- A search that is cut off, or a ticket whose label history cannot be read in full, starts nothing and alerts you.
- Tickets the factory files for itself under Jira are named `FACTORYALERT-n`, `FACTORYMAINT-n` and `FACTORYSECURITY-n`. A Jira
  project key cannot be that long, so they never collide with an issue. They run from the stored draft, and their comments stay
  in the state folder (`<state>/tracker/<id>.comments.json`), not in Jira; the PRs they open are the place to look.

## Backups

`factory backup` (or the `backup` schedule) writes `factory-backup-<workspace id>-<time>.tar.gz`. It holds what a resumed ticket
reads and it lists what it leaves out. Set `service.backup.dir` to another disk. `factory restore <archive>` refuses to replace a
state folder with data unless `--force`, and then moves the old files to `pre-restore-<time>/`. An archive from before this
format is history only: the restore says so, and holds the jobs that were running so they do not start without their files.

## Rotate a key or token

```sh
factory secrets list                 # which known secrets are stored
factory secrets set ANTHROPIC_API_KEY   # reads the value from stdin
factory secrets remove GITHUB_TOKEN
```

After changing the model key, `factory serve` restarts the model proxy on its next job (the proxy restart stamp includes the
key). Then `factory doctor --sandbox` to confirm. Tokens are never put in the plist, the config or a command line.

## Spending

`budgets.dailyUsd` is enforced twice: by the orchestrator before each job and by the model proxy on every call. When the
ceiling is reached the proxy answers 429 and jobs are held. To raise it, edit the workspace config and restart `serve`.

`budgets.perTicketUsd` is checked before each agent run, so a ticket can end a little over it (the last run is allowed to
finish). A big ticket that stops with "spent $X of its $Y budget" can be continued with a larger cap for that one run:
`factory resume <TICKET> --budget 10`. Nothing is written to the config, and the daily ceiling still applies.

## Check the environment

```sh
factory doctor             # config, Docker, tokens, supervision (Node PATH, macOS folders)
factory doctor --sandbox   # probes the agent sandbox: no secrets, no direct network, proxy reachable
factory doctor --stack     # boots the repo stacks twice to check they are repeatable
factory selftest           # feeds the gate known good and bad patches; no model spend. All scenarios must pass
factory gc                 # removes Docker resources the factory created (containers, networks, images)
```

Scenarios do not depend on images already in Docker.

## Reading the requirements table in a PR

Near the top of every PR is a table headed "What the ticket asked for, and what shows it is done". It answers one question: is the thing
the ticket asked for really done, and how do we know?

- The rows are the ticket's asks, listed by the investigator before any code exists (R-1, R-2 …), each with the ticket's own words. The
  coder cannot change the list. A plan with no list says so, and then nothing maps the ticket's asks to proof: read the change against
  the ticket yourself.
- The status is decided by the plane from what it ran, never from what an agent says:
  - **shown by the plane**: the coder named a test file that the patch added or changed, and the changed tests failed on the base
    commit and pass on the candidate (reproduction grade R1 or R2); or the named reproduction journey failed on the base and passes;
    or your own acceptance cases ran and all passed (counts only, never their content).
    For a feature or chore the same pair of runs is made (checks `T1:<repo>:new-tests-fail-on-base` and `new-tests-run-on-candidate`): a
    new test file that fails on the base commit and passes on the candidate is shown. It is judged by the whole file, not each test in it,
    and read from the test runner's own result line: a file that "was not found" or "not run" on the base is never counted as failing.
    This check is evidence for you; it never fails the gate and never changes the reproduction grade (R0 to R2 stay for bug tickets).
  - **a change was made (not proved)**: the file was touched (a requirement that is a change, such as editing a config file), or a
    test was added for a feature and the unit tests pass, though it was not shown to fail before. For a feature the row says which:
    "it also passes without the change, so it does not show the new behaviour", or "it could not be run on the base commit".
  - **claimed only**: the coder pointed at a test, journey or file the plane could not confirm. The reason is in the row, for example
    "tests/conftest.py was not added or changed by this patch". This is the row that would have caught a PR that passed while
    never touching the file the ticket named.
  - **proven from the patch**: a plain rule about the patch itself, which the investigator tagged with a `constraint` (no file under
    these paths touched; only files under these paths touched; no dependency manifest or lock file touched; no added line with an email
    address). The plane reads it from git on the verified commits, so no test is needed and no claim can stand in for it. It counts as
    shown. A requirement without a tag behaves as before.
  - **violated**: the same kind of rule, and the patch breaks it. The row names the files, the plane raises the flag
    `constraint-violated` and the gate is flagged (never failed, never passed). Unlike a missing proof, this is a fact read from git.
  - **not shown**: nothing maps to it.
- **A test file the runner did not run.** If the change adds or changes a test file and the repo's own runner did not run it (for example
  its include pattern only collects `*.test.ts` and the file is `.test.tsx`), the plane raises the flag `test-not-collected`, lists it
  under "Needs your eye", and marks every requirement that points at that file as claimed only. It is advisory: it flags the PR, it
  never fails it. The fix is usually in the repo's runner configuration, which is yours to change. Read for vitest, jest and pytest;
  for other runners the check says "not checked".
- The independent reviewer gives a verdict per requirement (met, not met, could not tell). It is listed in the same row and labelled
  as a model's opinion. It never turns a not-shown row into a shown one, and a "not met" is repeated under the headline.
- The headline says `Requirements shown: N of M`, and every row that is not shown is listed under "What to look at", so a green
  headline cannot hide an open ask.
- The gate does not change. To have the factory flag (never fail) a PR with an unshown requirement, set
  `verification.requireRequirementsShown: true` in the workspace config; the PR is then a flagged draft with the reason named.
- To get a row to "shown" on a bug fix, the ticket's ask must be something a test can show: say what input gives what output.

## Lessons from your reviews

```sh
factory learn                     # reads your reviews on factory PRs and writes proposals to <workspace>/memory/proposed/
factory remember <repo> "<text>"  # promote a lesson into the repo's notes (review the git diff, then commit)
factory memory [repo]             # what the factory remembers
```

Proposals are quoted from your own comments and never reach an agent until you promote them.

## Run a ticket from GitHub (self-hosted runner)

`.github/workflows/factory-run.yml` runs `factory run <KEY>` from the Actions tab ("Run workflow", then a ticket key), so a run does not need a terminal. It runs on a machine you control, so Docker, the toolchain images and the workspace folder are already there. It opens draft PRs as usual and merges and deploys nothing. It is started only by hand; nothing anyone opens, comments on or labels can start it.

Set up once, in GitHub (the factory cannot do this or read any of it back):

1. **Register a runner.** In the factory repo: Settings, Actions, Runners, New self-hosted runner. Follow the commands it shows on the machine that runs the factory, and give it the label `factory`. Start it with `./run.sh` in your logged-in session (not as a background service) if the factory's tokens are in your macOS keychain, because a service cannot read the login keychain.
2. **Create an environment named `factory`** (Settings, Environments) and add yourself as a required reviewer, so every run waits for your click.
3. **Add a variable `FACTORY_WORKSPACE`**: the path of the workspace folder on that machine.
4. **Secrets are optional.** If the runner can use the keychain, set none. Otherwise add `ANTHROPIC_API_KEY` (from an Anthropic workspace with a spend limit), `JIRA_EMAIL`, `JIRA_API_TOKEN` and `FACTORY_GITHUB_TOKEN` to the `factory` environment. An empty one falls back to the keychain.

Never add a credential of a product the factory works on (a production database string, a cloud token). The job summary shows the ticket's status line and PR links only, never agent output, which can hold customer data.

A GitHub-hosted runner is not supported: it starts empty, and the event log, queue and spend ledger live in the workspace folder. That needs the shared state layer in `docs/proposals/0003-scaling-hosting-and-fleets.md` first.

## Run one real feature

A feature is the one kind of ticket where you write the proof before the factory starts: acceptance cases, hidden from the
coder. Without them the gate is flagged, never passed. Nothing below has been run on a real feature yet; the first one will
show what is missing.

1. **Write the ticket** with the kind `feature`: what a user can do afterwards, in the user's words, with numbered acceptance
   criteria if you can (a UI ticket must tie each one to a test or story).
2. **Optional: have it read first.** `factory explore <TICKET>` posts what the code looks like and what is still undecided.
3. **Scaffold your cases.** `factory acceptance new <TICKET>` (add `--from-explore` to get the explorer's notes in
   `CANDIDATES.md`). It writes templates ending in `.example` that the plane does not read, so nothing is live yet.
4. **Write the cases.** Copy a template to `001.json`, give it a real name, and fill it in with invented values (no real
   customers, no email addresses). A case is a journey: HTTP steps against a service, browser steps (open, click, fill), and
   probe steps (a read-only query the repo's profile defines). Write it so it **fails on today's code**. Tests in the repo's own
   language can go under `acceptance/<TICKET>/overlay/<repo>/`.
5. **Check them.** `factory acceptance check <TICKET>` reads the files with the same schema the plane uses and runs nothing. It
   fails on an unreadable case, a case that asserts nothing, a service or probe that does not exist, an email address, an
   unedited template. A path no feature documents is only a warning, because a new feature adds a route.
6. **Check the ticket.** `factory feature-ready <TICKET>` prints one screen: ticket text, kind, cases, a profile for each repo
   with a stack, and the budget. A feature usually costs $2 to $5 (the cap is `budgets.perTicketUsd`); if it says the cap is too
   low, run with `--budget 10` for this run only.
7. **Run it.** `factory run <TICKET>`. Your cases run on a stack of their own and report counts only; the coder never sees them.
8. **Review the PR as usual.** What to look at: the gate line for acceptance (passed, failed or "did NOT run"), the reviewer's
   notes (a part of the ticket it says is not done is a reason to hold the PR, whatever the banner says), and whether the change does what you meant
   beyond what your cases check. A case that passed before the change proves nothing; if the base also passes it, tighten it.

Never write the cases from the coder's output or the explorer's notes alone: what counts as done is your decision.

## UI tickets with a Figma link

A ticket labelled `ui` (or `playbook:ui-feature`) can carry its design as a **Figma link** instead of, or as well as, image
attachments. The factory reads the link on this machine, exports the frames as images and writes a short quoted summary of
them (frame names, text, colours, fonts, auto-layout spacing). The investigator and coder see both, and the design
comparison treats the exported frames as references exactly like attached images.

**Where to put the link (Jira).** Any of these works; the factory reads them all, and only from you:
- in the story **description** or in a **comment you wrote**: pasted as a plain URL, as a link on some words, or as a Jira
  smart link (the card that appears when you paste a URL);
- as a **web link** on the issue (the "Link" button), or the link the Figma for Jira integration adds.
A comment from anyone who is not in `adapters.jiraOwners` is ignored. With the file tracker, put the URL in the ticket's description.

**What to paste.** Copy the link of a **frame** (in Figma: right-click the frame, Copy link to selection): it has a
`node-id=` in it, and that frame is what gets exported. A link to a file with no `node-id` exports the first page's top-level
frames (at most six). At most five links per ticket and ten images in all. Only `https://www.figma.com/design/...` and
`/file/...` links count; board, prototype and slide links have no frames to export and are ignored with a note. Figma's own
dev-mode "view only" links work the same way.

**Switch it on once.**
1. In Figma: Settings, Security, **Personal access tokens**, Generate new token. Give it the scope **File content: read-only**
   and nothing else. Use an account that can open the files.
2. Store it on the machine that runs the factory: `factory secrets set FIGMA_TOKEN` (it asks for the value without echoing it).
   On a cloud machine put it in the environment, a secrets folder or AWS SSM like the other credentials ([cloud.md](cloud.md)).
3. `factory doctor` shows a `figma token` line: set or not set. It is never a failure; a ticket without a Figma link does not need it.

**What it never does.** The token is read on the host only and is not passed to any agent container or plane command. The ticket
text is untrusted, so a link is used only if its host is exactly figma.com or www.figma.com over https and its file key and
frame id have the expected shape; requests go only to `api.figma.com`, and exported images are downloaded only from Figma's own
image hosts, without following a redirect, as PNGs of at most 5 MB. Whatever comes back from Figma is cut to one quoted line and
handed to the agents as data, not instructions.

**When it cannot be read** (no token, the token cannot see the file, a rate limit, a frame that no longer exists) the ticket
still runs, and the pull request says so under "Needs your eye": *The ticket links a Figma file but it could not be read
(reason); no design reference was used.* Fix the cause and run the ticket again (`factory run <TICKET>`, or `factory resume`):
a read that exported nothing is tried again on each run, three tries in all, and a read that worked is kept and never repeated for
that round of answers. You can also `factory design add` the images by hand. If you gave a `design.json` (viewport, scale) it is
kept; otherwise the render is drawn at the first frame's size at 2x, as exported.

## MCP servers

The factory can read from an MCP server (a design tool, a tracker, session replay, observability) for a ticket. Read `mcp/README.md` for the rules and `docs/proposals/0007-mcp-integration.md` for why. In short: the **engine** calls the server, on the host, for a server you approved in `<workspace>/mcp/servers.yaml`; the answer is scrubbed of email addresses and credentials (always), cut to size and quoted into the investigator's and coder's brief. Agents never get an MCP tool or a network, and the reviewer never gets the data. Nothing is enabled by default: the registry is empty, no adapter runs, and no vendor is named anywhere in the code.

```
factory mcp list                # every entry: status, tools, scrubbers, whether its token is set, and what did not validate
factory mcp check [name]        # an approved server only: opens a session and lists its tools; compares them with the allowlist; never calls a tool
factory doctor                  # one line: "mcp: N approved, N proposed" (never a failure)
```

A server moves `proposed`, then `approved` (or `disabled`), and only a person edits that line. A proposed server is never contacted.

### Before you approve a server at work

Do not approve a server until every point has an answer. These are decisions for people, not for the factory.

1. **What personal data can this server return** (emails, names, IP addresses, session content, request bodies), and has the company's security, privacy and legal owner agreed the factory may read it?
2. **A token with read-only scope, and the exact tools to allowlist.** Nothing that writes, deletes, replays user sessions into other systems, or exports in bulk.
3. **The scrubbers needed beyond the always-on emails** (names, IP addresses, user ids, tokens in URLs), and a deliberately failing test string for each one (`test/mcp-scrub.test.ts` is the model).
4. **Try it against a non-production environment, or a project with synthetic data, first** and look at what comes back before pointing it at production.
5. **Data residency and retention.** The event log keeps only the tool name, the argument hash and sizes, never content. The scrubbed summary is in `<state>/mcp-results/<ticket>/` and `<state>/mcp-sections/<ticket>/` (and, once a run used it, the run folder); delete those folders to delete it. Decide who may read the state folder and for how long it is kept.
6. **Where the secrets come from at work:** an AWS SSM path or a mounted secrets folder (`docs/cloud.md`, "Credentials"). The work workspace has its own `mcp/servers.yaml` and its own tokens, separate from any personal workspace. Never reuse a personal token or catalogue at work.

A work setup normally runs the factory on a company machine or VM (`docs/cloud.md`). Get the company's approval before sending company code to the model API at all: that is a separate decision from MCP, and it comes first.

### Letting an agent ask for outside data

An investigator or coder can ask the engine to look something up; the engine decides. The source is a **data source: built-in adapter or MCP server**, both named in `<workspace>/mcp/servers.yaml`. MCP is optional: use a built-in adapter when the vendor's API is simple and read-only, an MCP server when it saves real work. A local stdio server is third-party code running on this machine (pin an absolute path and review it); a hosted one is a vendor endpoint with the same privacy question as the vendor's own API.

To open a source to requests, in its entry set `agentMayRequest: true` (or rely on `usedFor`), `requestTool` (MCP only), optionally `refPattern` and `refHint`, and `approval`. The default `approval: owner` means you are asked before the first look at each ref:

> The agent wants to look at outside data before it goes on: - <source> for <ref>, because <why>. Reply approve to allow it, or anything else to refuse.

Reply exactly `approve` to allow it. Any other reply refuses it, the agent is told so, and it is not asked again. A ref is only accepted when the ticket, one of your answers, a design link or an issue link names it word for word. See `mcp/README.md`, "Letting an agent ask for outside data", for every rule.

Where to see what happened: `factory trace <TICKET>` ("Outside data the agents asked for"), the PR's folded Technical details, and "Needs your eye" when a request was not approved or its result was withheld. None of them shows the data itself.

Not proved: no real model has issued a request yet; the channel is tested with a scripted runner and fake sources.

### What is not proved

No real MCP server has been contacted. The transports and the broker are tested against fakes. A real server's exact auth, tool names, annotations and response shapes are unverified until it is tried on non-production data.

## Mutation testing (optional, per repo)

A mutation check changes the code a ticket touched in small ways and sees whether the repo's tests notice. Tests that would still pass with the change broken are tests a person should read twice. It is off until a repo opts in, and it is advisory: it can flag a pull request, never fail it or raise its gate.

To opt in, add `commands.mutation` to the repo's entry in `service-map.yaml`: a command that mutation-tests the changed files with whatever tool the repo uses (Stryker, mutmut or another) and writes a result file. The factory knows no tool; the repo's wrapper does. The command runs in the repo's own toolchain container, after the unit tests pass, and gets three environment variables:

- `FACTORY_CHANGED_FILES`: the files the ticket changed (tests left out), one path per line.
- `FACTORY_BASE_SHA`: the commit the ticket started from, for a tool that can limit itself to changed lines.
- `FACTORY_MUTATION_OUT`: the file to write, as JSON: `{ "mutants": 12, "killed": 9, "survivors": [{ "file": "src/order.ts", "line": 40, "description": "flipped a comparison" }] }`.

Judging is set in `factory.config.yaml` under `verification.mutation`: nothing is flagged with fewer than `minMutants` (default 5) mutants; below `minKilledRatio` (default 0.6) of them caught, the PR is flagged `mutation-survivors` and its "What to look at" lists the survivors by file and line. A command that fails, times out (`timeoutMinutes`, default 10) or writes nothing readable is flagged `mutation-not-run`, so a broken wrapper is visible and not silent. A flag sends the branch to `factory/flagged/<ticket>` like any other flag.

## Unused code and dependencies (optional, JS/TS first)

A package that nothing imports is attack surface and a supply-chain risk that costs nothing to remove, and a guard (an auth, token or validation function) that is written and never called protects nothing. This check finds both in what a change introduces. It is advisory: it flags a pull request and never fails it.

To opt in, add `commands.unused` to the repo's entry in `service-map.yaml`. For a JavaScript or TypeScript repo that uses knip:

    unused: npx --yes knip --no-exit-code --no-progress --reporter json > "$FACTORY_UNUSED_OUT"

`factory onboard` prints this line for a Node repo and writes nothing for you. The command needs the network for `npx` unless the repo has knip as a dev dependency (then use `npx knip ...` and it needs none). It writes knip's JSON report to `FACTORY_UNUSED_OUT`; `FACTORY_UNUSED_SIDE` says whether it is running on the `base` or the `cand` (candidate) commits, and `FACTORY_BASE_SHA` is the commit the ticket started from. Another tool works if it writes the same shape (`issues` with `files`, `dependencies`, `devDependencies`, `unlisted`, `exports`).

It runs once the unit tests pass, on the base and on the candidate, and only what the change introduced is flagged, never what was already there:

| Flag | Meaning |
|---|---|
| `unused-dependency-added` | A package nothing imports was added or left behind by the change |
| `unlisted-dependency` | The change imports a package that `package.json` does not list |
| `auth-export-unused-added` | A new export named like a guard (auth, token, session, permission, role, admin, csrf, cors, sanitize, escape, validate) that nothing calls |
| `unused-file-added` | A file the change added that nothing imports |
| `unused-dependency-removable` | On a `security-bump` ticket: the advisory is against a package the code never imports, and the change keeps it, so removing it fixes the advisory without an upgrade |
| `unused-not-run` | The command failed, timed out or wrote nothing readable, on either side. Never read as "clean": without both reports an old finding cannot be told from a new one |

Counts of dead code (files, packages, imports, exports) go in the log as counts only. `verification.unused.timeoutMinutes` (default 10) bounds each run. Knip needs to understand the repo's frameworks: a Next.js or Vite app with dynamic imports can show false positives, so read a flag as a lead.

Knip is not a vulnerability scanner. It cuts what there is to scan: remove the package instead of upgrading it, and the `security-audit` playbook gets the unused guard functions as leads for routes that may be missing a check. A selftest uses a stand-in command (a one-line script that prints knip-shaped JSON) because the real knip needs the npm registry; the report shape was checked against a real knip 5 run.

## Scan a repo for known vulnerabilities

`factory scan <repo>` lists the known vulnerable dependencies on the repo's default branch. It is read-only: it clones the branch into a
temporary folder, runs the audit tools in containers, and prints what they found. It files no ticket and changes no repo. Add `--json`
for a machine-readable form. It needs network access from Docker to fetch advisory data.

A repo is scanned in **parts**, one per folder that has its own package manifest (up to three folders deep): `requirements*.txt` or
`pyproject.toml` (pip-audit), `package.json` with a lock file (npm audit or pnpm audit), `go.mod` (govulncheck). A repo with a Python
backend and a Node dashboard is scanned in both. Each part runs in the image for its own ecosystem. The output names the part for each
finding, and the same advisory in two parts is two findings.

- A part that cannot be scanned (no lock file, a scanner that times out or prints nothing readable, an ecosystem with no scanner: yarn,
  Rust) is printed as `NOT SCANNED` with the reason and makes the command exit 1. It is never counted as "no vulnerabilities".
- The Python scan of the repo's own root looks at the packages the install command put in the container, so it can list the toolchain's own
  `pip`. A Python part elsewhere in the repo is scanned from its `requirements*.txt` files.
- A dependency-bump ticket is judged the same way: the plane scans every part before and after the change, fails a bump that adds a
  vulnerability in any part, and flags (never passes) one where a part could not be scanned.
- To choose the parts yourself, or to say how a part is scanned, give the repo's service-map entry
  `scan: { targets: [{ path: dashboard, ecosystem: node }, { path: ., ecosystem: python, commands: ['./audit.sh'] }] }`. `commands`
  replace the scanner's own, run in the part's folder, and the last must print the ecosystem's audit report on standard output.

## Code scanning and the Snyk question

Snyk is a paid service with an account. Its three jobs have free tools that need no account, and the factory uses them like this.

| Snyk does | Free tool | Where it is in the factory | Needs |
|---|---|---|---|
| Known vulnerable dependencies | `npm audit`, `pnpm audit`, `pip-audit`, `govulncheck` | The native scanners: `factory scan`, the vulnerability trigger and the bump gate | Network from Docker |
| The same, from one database for every ecosystem | OSV-Scanner (Google, open source) | `factory scan --osv`, or `scan: { osv: true }` on a repo | Network (osv.dev), the `ghcr.io/google/osv-scanner` image, no install |
| The same, as GitHub sees it | Dependabot alerts (free on private repositories) | `factory scan --github-alerts` | A token with "Dependabot alerts: read", alerts turned on for the repo |
| Weaknesses in the code itself (Snyk Code) | Semgrep OSS | Check S1, `commands.sast` | The rules download needs the network in the container; no login |
| Secrets in a patch | the factory's own screen | Every agent patch, always | Nothing |

**Dependencies, three sources.** `factory scan <repo> --osv --github-alerts` runs the native scanners, then OSV-Scanner over the same checkout, then
reads Dependabot's open alerts. An advisory several sources found is listed once with `[audit, osv, github]` after it. One only a second source
knows is listed with only that source, and a source that cannot answer prints one plain line (`osv: not run (...)`, or how to turn
Dependabot alerts on) and the rest still prints. A 403 or 404 from Dependabot means alerts are off or the token lacks the permission: turn them
on under Settings, Code security, Dependabot alerts, and give the token "Dependabot alerts: read".

**The bump gate stays native by default.** It judges a bump with the same scanners on the base and the candidate. A repo can opt in
(`scan: { osv: true }` in its service-map entry) and OSV's findings are then in both lists, so a ticket that names an advisory only OSV knows can
be shown fixed, and the vulnerability trigger files such an advisory as a ticket too. OSV must answer on both sides or on neither: if it fails on
one, the gate uses the native scanners alone and says `osv: not run`, which flags the bump and never passes it.

**Code scanning (S1).** Give a repo `commands.sast` and the plane runs it on the base and on the candidate after the unit tests pass, and flags
only a finding the change introduced (matched on rule, file and the rule's message, not on a line number, so moved code is not new):

```yaml
commands:
  sast: semgrep scan --config p/default --json --quiet --metrics=off . > "$FACTORY_SAST_OUT"
```

`sast-finding-added` lists at most five (rule, severity, file and line, never the code) and says how many more. `sast-not-run` means the command
failed, timed out or wrote nothing readable; it is never read as clean. It never fails a pull request. Semgrep must exist where the command runs:
a Python toolchain image can `python -m pip install -q semgrep &&` before the command, and a repo whose toolchain has no Python (the shared Node
image) can name a tool image in the workspace config, `verification: { sast: { image: semgrep/semgrep:<a pinned version> } }`, and the command then
runs there with the checkout copied in and the repo's install not run. `factory onboard` prints the suggestion and writes nothing. Without a login
Semgrep leaves the matched source out of its report, and the plane never copies a source line.

**What Snyk has that this does not.** A hosted dashboard and history, fix pull requests it opens itself, licence checks, and its own curated
database and reachability analysis. The advisories here come from public databases (GitHub, OSV, PyPI), the same ones Snyk's own draw on; the factory
opens the fix tickets itself, as security-bump tickets that you review.

## Tests against a real Postgres (optional, per repo)

Unit tests that run on SQLite or a fake connection cannot see what only Postgres refuses: a boolean compared with an integer, a placeholder style, a missing cast. A repo that already has tests for this, which it skips unless a database is configured (for example a `tests/test_postgres_runtime.py` and two more), can have the plane run them for real.

To opt in, add `commands.postgres` to the repo's entry in `service-map.yaml`: the command that runs those tests. For a Python repo with pytest:

```yaml
    commands:
      postgres: python -m pytest -q -p no:cacheprovider tests/test_postgres_runtime.py tests/test_postgres_signal_runtime.py tests/test_script_queue_postgres_runtime.py
```

The repo's install command must already install the Postgres driver (`psycopg2-binary`); the Python toolchain image only has the build tools. After the unit tests pass, the plane (check `P1:<repo>:postgres`):

1. starts an empty throwaway Postgres (`verification.postgres.image`, default `postgres:16-alpine`) on a private, `--internal` Docker network, with its data in memory and a random one-use password, so it can reach nothing and holds nothing real;
2. runs the command in the repo's toolchain container, joined to that network, with `DB_BACKEND=postgresql`, `DB_DSN`, `AUTH_DB_DSN`, `SCRIPT_QUEUE_DB_BACKEND=postgresql` and `PG_INTEGRATION_TEST=1`. The settings are synthetic and are not part of any cache key;
3. if it fails, runs the same command on the base commits against a fresh database, so a failure that was already there (`baselineRed`) is told apart from one the change caused, exactly as for the unit tests;
4. removes the database and the network, whatever happened.

A P1 that fails because of the change fails the gate like a unit test does. A database that could not start (no image, no Docker network, no answer within `startTimeoutSeconds`) is flagged `postgres-not-run` and the check is left out: nothing was learned about the change, so it is never reported as failed. A passing run notes how many tests were skipped, so a command that skips everything is visible. `timeoutMinutes` (default 10) limits the command.

What it does not prove: the throwaway database is empty and recent, not a copy of production. It finds queries Postgres refuses; it does not find a slow query on a large table or behaviour that depends on real data. The two selftest scenarios `postgres-pass` and `postgres-only-bug` show the check passing, and catching a query that the repo's fake-connection unit test accepts.

## Migrations and components

**A new component.** `factory component new <spec.yaml>` writes the repo, the ticket (labelled `playbook:component`) and your
hidden acceptance tests. Run it with `factory queue add <ID>`. The agents build to the interface in the spec, add no dependency
and no CI, and leave the profile entry to you; the plane lays your hidden tests over the candidate.

**A code migration.** Label a chore `playbook:migration`. The investigator proposes a campaign (nothing is changed); read it with
`factory campaign show <id>`, fix any problems it lists, and approve it. Each step is a ticket and a pull request you merge and
accept (`factory campaign advance <id>`).

**Campaigns under Jira.** With `adapters.tracker: jira` and `adapters.jiraProject` set, starting a step creates a real Jira issue for it
(a Task, or a Story for a feature step, so its kind survives the round trip) and that issue's key is the step's ticket id. The key is
written to the campaign file before the step is queued, and every issue carries a label naming its campaign, step and attempt
(`fstep-<campaign>-s<step>-a<attempt>`), so a crash or restart finds the issue again and never makes a second. A step you redo or
resume (`factory campaign redo`, `resume`) gets a new issue, with a comment naming the one it replaces; the campaign's own ticket gets
one comment per step. The factory never adds the `factory` label to a step's issue, because the service polls that label and
another workspace could start the step; list it under `campaign.stepLabels` if you do want it. The issue is created with your own
Jira token, so you are the author of every label on it; the factory adds no control label (`playbook:`, `ui`, `security-bump`). Jira's
search can lag a few seconds, which only matters if the service restarts within that time of making an issue.

**Rehearsing a step on synthetic data.** A step that changes data, a schema or anything real is `irreversible`, and the factory
never runs it. The plan is refused unless the step is marked `"rehearse": true`, and the repo must give the command:

```yaml
repos:
  api:
    commands:
      rehearse: sh scripts/rehearse-backfill.sh   # applies the migration to the synthetic seed, checks it, and undoes it if it can
```

When the campaign reaches that step, the factory runs your command on a fresh copy of the default branch, in a container with no
network (the install runs first, then the container is taken off every network), and records the result. A failed rehearsal
pauses the campaign with the last lines it printed. `factory campaign rehearse <id>` runs it by hand. `done-by-hand` is refused
until a rehearsal has passed, so you are never the first to try the step. A reversible step marked `rehearse` is rehearsed when you
run `factory campaign advance`, before it is accepted.

What a rehearsal is not: proof that the real migration is safe. It runs your command on the synthetic seed, nothing else; the real
data, locks, volume and timing are still yours to judge. Take a backup first, as always.
## Security tickets

Three kinds, all drafts you review. The factory never rotates a secret, edits CI or deploy files, or merges.

- **Dependency bump** (`security-bump`, or the `vulnerability` trigger): a manifest-only patch; the plane scans base and candidate. Off until `security.dependencyBumps.enabled` is set.
- **Audit** (a ticket with the label `playbook:security-audit`): the investigator reads the code and answers with findings; nothing is changed. Under `factory serve`, each finding becomes a draft ticket (label `security-fix`) in the queue and waits for `factory queue approve <id>`; the day's limit on self-made tickets (`service.selfMadeMaxPerDay`) applies. Without the service, the findings are in the answer on the ticket and you file the ones you want.
- **Fix** (label `security-fix` or `playbook:security-fix`): the coder first writes a test that shows the weakness on synthetic data and fails on the base; the reproduction grade says so (R1 or better). A fix with no such test is flagged, not passed.

A patch that adds something shaped like a credential (a private key, a cloud or GitHub or Slack token, a model API key, a JWT, a database URL with a real-looking password, a long literal assigned to `password`, `secret`, `token` or `api_key`) is rejected before verification and the coder is told the file and the kind, never the text. Placeholders and the factory's own synthetic markers (`factory-test`, `synthetic-test-secret-not-real`, `example.invalid`, `sandbox-placeholder-not-a-key`) pass. A secret found by an audit is reported as a place and a kind; rotating it is yours.

The reviewer reads every PR for authorization, input reaching SQL, a shell, a path or a template, secrets and personal data in logs, new network calls and error messages. A finding there is a comment for you unless it is a clear defect the coder can correct.

## Letting agents use a browser (optional)

By default an agent cannot run the app or a browser: it reads the code and writes a test or a journey that the plane runs. That is
the safe default, and it makes agents weak at UI work, because they write locators for pages they have never seen. A workspace can
switch on a browser:

```yaml
# <workspace>/factory.config.yaml
agent:
  browser:
    enabled: true
    timeoutMinutes: 15       # how long the stack may take to build and boot
    minDockerMemoryGb: 6     # below this the browser is skipped and the agent is told
```

What happens for a run of the investigator or the coder (the other roles never get one): the factory builds the images of the repos
that have a stack at their BASE commits, boots the stack (profile from the repo's `stack.l4`, default `full`) on its own internal
network, starts a Playwright sidecar from the journey image on that network and on a second internal network shared with the agent
only, and gives the agent the `browse` command and a per-run token. When the run ends, however it ends, the sidecar, the stack and
the network are removed; `factory gc` removes what a killed run left (`factory-browse-*`).

Network layout, who can reach whom:

| | stack network (internal) | browser network (internal) | model proxy network | internet / host |
|---|---|---|---|---|
| stack services | yes | no | no | no |
| sidecar | yes | yes | no | no |
| agent container | no | yes | yes | no (a coder may reach the package registry through the allowlist) |

Rules that do not change: what an agent sees is not evidence (the plane runs its own browser on exact commits, and anything learned
must end up as a test or journey); the agent's screenshots are kept in `<state>/runs/<ticket>/agents/<run>/browse/` for you to read
and are never put in a PR, the manifest or the review bundle; page text is untrusted input and the brief says so; the coder sees the
BASE app, not its own edits.

Memory: a stack plus an agent need several GB. Docker Desktop's default can be too small; this repo's checks use 6 GB as the
floor. When Docker has less, the agent's brief says the browser is unavailable and the ticket carries on. A browser that fails
to start never fails a ticket.

To check the containment yourself: `pnpm factory selftest agent-browser-contained` runs a scripted agent in a real sandbox
container against the fixture stack (14 checks: it works, off-stack addresses are refused, no route to the internet or to the
stack except through the sidecar, a token is required, and nothing is left afterwards).

## How a playbook is chosen

The investigator reads an index of the playbooks (name, one line on when to use it, and the skills when `agent.skills.enabled`) and writes `playbook`, `playbookWhy`, optionally `skills` (at most four, existing names) into its plan. The coder is given the playbook the engine resolves; it never chooses. The rules, in code (`src/agents/playbook-choice.ts`):

1. Your `playbook:<name>` label always wins. The agent's choice is recorded and ignored. A reference-only playbook you label still makes the ticket ask you a question.
2. The labels `security-bump`, `security-fix` and `ui` are a floor: they keep their playbook and the agent cannot pick a lighter one.
3. Otherwise the agent's choice is used if the playbook exists, is active and fits the roles that will run. An unknown, reference-only or wrong-role choice, or an unknown skill, falls back to the ticket kind with a plain note in the PR. It never fails the ticket.
4. When nothing fits, the agent chooses `figure-it-out` and writes a `procedure` (steps, the checks that prove it, what it won't touch, risks). A plan whose procedure names no test, journey, command or probe is rejected and retried. The PR says "No playbook fit this ticket; the agent designed its own approach" under "Needs your eye": read the procedure in the plan. It is not a reviewed playbook and relaxes no rule.

The PR's folded Technical details and `factory trace TICKET` show `Playbook: <name> (chosen by the agent | by your label | by ticket kind) — <why>`. Every ticket records the agent's choice, the old rule's choice and which was used; `factory playbooks --choices` lists them with the gate and reviewer verdict, and counts disagreements. Set `agent.playbookChoice: label-only` to go back to the old rule (the choice is still recorded).

## Skills for agents (optional)

Playbooks tell an agent how to do one kind of ticket. Skills are a second, smaller thing: named bits of guidance an agent may open when
its description fits ("diagnose a bug with a tight feedback loop", "how to write for agents"). They are off by default. To switch them on:

```yaml
# <workspace>/factory.config.yaml
agent:
  skills:
    enabled: true
    # vendored: [tdd, diagnosing-bugs]   # offer only these of the vendored skills (empty = all of them)
    # workspace: false                   # ignore the skills in <workspace>/skills
    # maxSkills: 16                      # most skills one agent is offered (1 to 40)
```

- Only the **investigator** and the **coder** get skills. The reviewer never does, so its view of a change stays independent.
- They are copied into the agent's run folder and mounted **read-only** at `/workspace/.claude/skills`. The agent cannot change, add or
  remove one, and nothing under it can end up in a patch (patches are taken from `/workspace/repos/<name>` only).
- A skill is **instructions only**: `.md` files, at most 12 files, 64 KB each, 256 KB in all. No script, no executable, no link, no hidden
  file. Any text that would run a command when a skill loads (an exclamation mark followed by a backtick command) refuses the skill. A
  skill that looks like it holds a credential is refused. The copy the agent gets has only `name` and `description` in its frontmatter,
  so a skill cannot grant itself tools, hooks or a model.
- The brief says which skills exist, and that the brief and the playbook come first.
- Where they come from: built from the briefs and the playbooks (`factory-plan-json`, `factory-coder-notes`, `factory-evidence-rules`, and
  the `factory-playbooks` router, which lists the playbooks that fit the role and marks reference-only ones as not runnable; adding a
  file to `playbooks/` changes it with no edit); copies of pstack and Matt Pocock's skills under `skills/vendor/`, each source pinned to a
  commit with a hash per file in `skills/skills.lock.json`; and your own under `<workspace>/skills/<name>/SKILL.md`, which replace any of the
  above with the same name.

`factory skills` lists every skill, its source, roles and size, which were refused and why, and whether the vendored files still match
the lock. `factory doctor` shows one line for it. A refused skill is simply not delivered; a vendored file that no longer matches the lock
is refused too, so a change is always one a person reviewed.

**To add your own:** put `<workspace>/skills/<name>/SKILL.md` in git, with `name` equal to the folder and a one-line `description` (300
characters or fewer, written as "Use when ..."). Read it as you would a playbook before you commit it.

**To update a vendored source:** copy the new files into `skills/vendor/<source>/` unchanged, read the diff, run
`factory skills lock <source> --commit <sha> --date <date>`, and commit the files and the lock together. `pnpm verify` fails if they
disagree. `factory selftest` has a scenario (`agent-skills-delivered`) that runs a scripted agent in a real container and checks the
folder is there, readable and not writable.

## Why a patch was rejected for a dependency file

A patch that touches a dependency manifest or lock file is rejected unless the ticket is a `security-bump` (see "Security tickets"), because a changed dependency is a decision for a person. One exception is on by default: a `package.json` whose only change is in `scripts` is accepted when none of the changed scripts is an install, publish or pack hook and none fetches from the network, pipes into a shell or runs an unpinned package. Turn the exception off with `patch.allowScriptEdits: false`. The rejection message says which rule applied and which script or field.

## Evidence in the repo and pruning

Off by default. Set `evidence.enabled: true` in the workspace's `factory.config.yaml` and every pull request for a ticket whose
checks ran browser journeys gets **one extra commit** from the factory, so a reviewer sees what the browser did without leaving the PR.

What it adds, in the repo that has the PR, under `factory-evidence/<TICKET>/` (change the folder with `evidence.dir`):

- `index.md`: each journey, whether it passed, how many pictures it took, and links to its GIF and video.
- Up to 8 screenshots (each at most 150 KB and 960 px wide) and one animated GIF per journey (at most 2 MB, 480 px wide, 8 frames a second). Each recording is also converted to an H.264 `.mp4` (`videos/<journey>.mp4`, at most 3 MB, 960 px wide, no sound) by the evidence image (`factory-evidence:0.2.0`, which fails to build if its ffmpeg has no H.264 encoder). The original `.webm` is kept only when the conversion failed and it fits. Videos are included only when the total stays under `evidence.maxKb` (default 4000). Over it, videos go first, then the longest GIFs, then screenshots from the end. `index.md` always stays and says what was left out; a dropped video is one plain line in the PR (`video dropped: over the size limit; the GIF shows the same run`).
- The PR text gets an "Evidence: what the browser did" section with the GIFs and a few screenshots shown inline, a `▶ video` link under each GIF, and a link to the index. GitHub cannot play a committed video inside a PR description, so the GIF is the inline view; the link opens the video in the repository's own file viewer (a signed-in reader of the repo). The links name the evidence commit, so they keep working after the branch is deleted.

How it stays honest:

- The commit is made by the factory's publish step, on top of the verified commit, and only adds files inside that folder. A patch from an agent that touches the folder is rejected, whether or not evidence is on.
- The evidence the plane recorded is for the verified commit. A PR head counts as that commit only when it is the verified commit plus a descendant that differs **only** inside the evidence folder, read from git: any other changed path, a symlink, an executable, a folder that only looks like the evidence folder (`factory-evidence-x/`), or a head that does not descend from the verified commit says no. `mergeable`, the autonomous merge, `republish` and the outcome score all use this one rule. Any other new commit voids the evidence as before.
- GIFs and shrunk screenshots are made by ffmpeg in a container with no network (image `factory-evidence`, built from `docker/evidence` on first use, which needs network once for `apt`). If it cannot be built or run, there are no GIFs, the pictures that already fit are kept, and the index says so.
- Everything is synthetic data, and email addresses and secrets are removed from the text. Pictures cannot be scrubbed, so the journeys must not show real data (they do not).

**Turning it on adds a commit to every PR with journeys**, and the evidence lands in your integration branch when the PR merges. Prune it:

- `factory evidence prune --dry-run` lists the folders that can go: tickets this workspace opened, whose PRs in that repo are all merged or closed (as recorded by `factory outcomes`), the last at least `evidence.keepDays` (default 7) ago. It lists what it keeps and why.
- `factory evidence prune` opens ONE draft PR per repo (`factory/evidence-prune-<date>`) that deletes those folders. It never force-pushes and never merges.
- While evidence is on, `factory serve` files a weekly `evidence-prune` job that **waits for your approval** (`factory queue approve <id>`) before it opens the PRs.
- Pruning removes the files from the tree, **not from git history**. Every picture stays in the repository's history, so each PR adds a little to its size; that is why the caps are small.

Not yet seen on a real PR: how GitHub renders the images and GIFs for a private repository (they are blob links with `?raw=true`, which render for people who can read the repository). Check the first PR before relying on it.

## When Docker misbehaves

A failed gate means the change failed a check. It never means the machine hiccuped. When an image build, a pull or a stack boot fails
because Docker or the registry misbehaved (Docker's credential helper hung or was killed, the daemon stopped answering, a registry
rate limit, a dropped connection, a full disk), the plane does this:

1. **Tries again**, up to `verification.infraRetries` more times (default 2), waiting `verification.infraBackoffSeconds` (default 20) times
   the try number between tries. A real build error (a type error, a failing `npm run build`, a missing package) is never retried.
2. **If it still fails, the level is "not run: infrastructure", not failed.** The gate is flagged, never failed, so no repair round is used
   and the coders are not told to change good code. The pull request says first, in plain words, that part of the change could not be
   checked because of a Docker problem and which command to run again. After one Docker-wide fault (the credential helper or the daemon),
   the rest of that verification does not try Docker again.
3. **The service tries again for you.** A ticket whose PR was opened with that note is re-verified from its stored commits (`factory
   republish <TICKET> --force` does the same by hand) 10 minutes later, up to 3 tries in all, at no agent cost. If Docker is still broken after
   the third, you get one alert, "Docker problem blocked verification of <TICKET>", and it is left alone.
4. **It is visible.** `factory doctor` has a "docker credential helper" check that asks the helper with a 10 second limit and says "hung" with
   the remedy. While a job runs, the service asks the helper every five minutes and also watches for a fast Docker command (`docker info`,
   `docker inspect`, ...) that has been running for over five minutes; either writes "docker seems hung" into `service.json`, and
   `factory health` prints it.

**The cause seen in real use, and the way around it.** Docker Desktop's credential helper (`docker-credential-desktop`) hung. Every
`docker build` or pull that looked up a registry login waited on it (14 stuck helper processes, the oldest an hour old) and died with
`error getting credentials - err: signal: killed` when the helper was killed. Public images need no login, so the factory can run with a
Docker config that has no helper:

```sh
mkdir -p ~/.factory/dockercfg
cp -R ~/.docker/buildx ~/.docker/cli-plugins ~/.docker/contexts ~/.factory/dockercfg/    # keeps compose, buildx and the current context
# ~/.factory/dockercfg/config.json: {"auths": {}, "currentContext": "desktop-linux"}   (the same file with "credsStore" removed)
export DOCKER_CONFIG=$HOME/.factory/dockercfg                                           # for a shell; a launchd unit needs it in its own environment
```

Do not edit `~/.docker/config.json` for this, and do not kill helper processes while builds are running: a build waiting on one
fails at once. The permanent fix is to restart Docker Desktop (Troubleshoot, Restart), which also clears the stuck helpers.
A launchd unit does not inherit your shell: add `DOCKER_CONFIG` to its `EnvironmentVariables` (the unit printer does not copy it, because
it only copies credential locations) and reload it with `launchctl bootout` and `bootstrap`.

## When the gate and you disagree

If a PR passed and you would have rejected it, or failed and you would have accepted it: keep the ticket id, write it down in
`backtest/cases.yaml` as a case with the outcome you expected, and run `factory backtest --only <ID>`. A gate verdict that
cannot be made to match the expected outcome is a bug in the gate, and a ticket for the engine itself.

## Reading a backtest report

`factory backtest` replays closed bugs and scores the factory against the human fixes. Two rows in its table need a person. The others are counted for you.

**Human tests that fail on a passing candidate.** For each case where the gate passed, the backtest runs the tests the human fix added or changed on the factory's code. A failing human test is not a finding by itself. It can mean the factory's fix is wrong, which is a real false green. It can also mean the test pins something the ticket never asked for: how an exception ends, how a backend is detected, or a change in another file.

The report lists each failing test by name, with a count of passes and failures. Next to each name is a hint that says whether the ticket uses the words of the test's name. The hint is only a hint. It never decides. A person reads each failing test and the factory's change, and decides which of the two it is.

In the first real backtest, 3 cases passed the gate and 2 of them had failing human tests. Both were read and judged over-specific: one test pinned a different way of detecting the database backend, and the other pinned an exception contract and a change outside the ticket. The real false-green count was zero, but the row showed two cases to read. Expect most rows to need this reading.

**Fixes a reviewer would merge.** This row, and the reviewer minutes per PR, need a person who reads the pull requests.

## Hidden cases: the agent drafts, you approve

Hidden cases (sealed cases) are browser and API journeys that no coding agent ever sees. They catch a change that looks right but behaves wrong. You do not have to write them all. `factory discover <repo>` drafts them for you, and you decide which ones count.

**How drafting works.** Run `factory discover <repo>` on a repo that has a level 4 stack. After it proposes a verification profile, a separate agent step drafts up to 10 hidden cases. You can also run only that step with `factory sealed draft <repo>`. Skip it in discover with `--no-sealed-draft`.

- The drafter looks at the repo, its visible journeys and its profile. When `agent.browser` is on and the stack boots, it also gets the agent browser on a throwaway copy of the base app. Otherwise it drafts from the code only, and the index says "Drafted from code only (not seen running)".
- The drafter has no skills and no credentials. It uses invented data only. Nothing of its run is kept for memory or for later agents.
- The engine screens every draft. It leaves out a case that is not a readable journey, asserts nothing, names an unknown service, holds an email address or credential-shaped text, or is too large. Each one is listed in the index with a reason code.
- The engine then runs each remaining case on the base commit in a throwaway stack. It records only whether the case passed. A case that needs a service from another repo is marked "did not run".

**Where the drafts wait.** Drafts go to `<workspace>/sealed/proposed/<repo>/`, with an `INDEX.md` that has one line per case. The verification plane never runs this folder and never counts it. No coding agent can read it. The name `proposed` is reserved, so a repo cannot use it as its live folder.

**Review and approve.**

1. `factory sealed list` shows counts: live cases and drafts waiting, per repo.
2. `factory sealed show <repo>` prints the index and every case. Each case is marked "passes on the current code", "did not pass on the current code" or "did not run".
3. `factory sealed approve <repo>` moves the drafts into the live folder. Use `--case 01,03` to choose. A draft that did not pass on the current code stays put unless you add `--force`. The command refuses to overwrite a live case with the same file name.
4. `factory sealed reject <repo>` deletes drafts. Use `--case` to choose.

A case that does not pass on the code as it stands is either wrong or a real bug. Read it before you force it. `factory doctor` reports "N sealed drafts waiting for your review". The approval is recorded in `<workspace>/sealed/approvals.jsonl`: who, when, which file and the base result, never the case text.

## Known limits

See `docs/reference.md` for the open findings, and `docs/roadmap.md` for what is not built.


## Set up the factory on a new project

For one repository, install once and run `factory init` inside the repository.

    curl -fsSL https://raw.githubusercontent.com/brianvanko/ticket-factory/main/scripts/install.sh | sh    # once per machine: installs, then runs factory setup
    cd my-project && factory init                                                                  # creates its workspace, registers it, checks its commands

`factory setup` creates `~/.factory/defaults.yaml`, which holds the tracker, models, and budgets every workspace shares, and stores your tokens. See "Install by hand" in the README if you do not use the script.

`factory init` writes nothing into the repository. It creates a workspace under `~/.factory/workspaces/<name>` and records the
pair in `~/.factory/projects.yaml`. If the repository's own checks fail, the workspace stays. Fix the repository, then run
`factory add .`.

For several repositories that share one workspace, create it yourself and add each repository.

    factory init-workspace ~/factory-workspaces/work
    factory --workspace ~/factory-workspaces/work add my-org/my-repo    # clone, detect the stack, run its checks, add it to the service map

The workspace for a command is the first of these that is set: the `--workspace` flag, the `FACTORY_WORKSPACE` variable, the
registry entry for the repository around the current folder, and the built-in demo.

Settings are layered, lowest first: the engine's factory.config.yaml, then `~/.factory/defaults.yaml` (or the file `FACTORY_DEFAULTS`
names), then the workspace's factory.config.yaml. Objects merge key by key. A list or value in a higher layer replaces the lower one.
`factory config show --where` shows the result and the file behind each value, and `factory config set <key> <value>` changes one.
Tokens are never in these files: `factory secrets set NAME`. Then run `factory --workspace <dir> doctor` before the first ticket.
