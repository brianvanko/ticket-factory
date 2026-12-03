# Proposal 0006: six ideas borrowed from a comparable software factory, and the skills they need

Status: built 2026-11-30, phases A to G, each its own commit after `pnpm verify`. What was built, and where it differs from the design below, is in "What was built" at the end. First real use, 2026-11-30 to 2026-12-01: the review-driven repair rounds ran on FAC-24 and found a real bug (a fix round that could not start discarded a passed, reviewed candidate), fixed in 0166aa1; `explore`, campaign lint, `retro`, the mutation check and the GitHub workflow have not yet run on a real ticket, repo or runner.

## Where this comes from

On 2026-11-30 the owner asked for a comparison with a public teaching repository (`mattpocock/cohort-005-project-fork-2`) that runs a software factory on GitHub Actions and the Sandcastle library. That factory has four label-driven workflows: explore, implement, review and implement-spec. The owner then asked for six of its ideas to be added here, with whatever skills they need. Our own design stays as it is where it is stronger: the verification plane computes the gate from evidence, agents run in a sandbox, the event log is durable, spend is tracked, and the owner reviews every pull request.

The six ideas, and what each becomes here:

| # | Idea | What the engine has today | What is new |
| --- | --- | --- | --- |
| 1 | A reviewer that fixes what a person does not have to decide | A read-only reviewer that must cite passing evidence; a repair round that takes the gate's failure reasons as feedback | A review-driven repair round: the review's fixable comments go back to the coder, and the result is verified and reviewed again |
| 2 | An explore step before any build | A discoverer role for repos, and the investigator's plan with `needsInfo` | A cheap, read-only triage over tickets that sorts them and finds duplicates |
| 3 | Spec to ordered queue, then work the queue | `multi-phase-plan` drafts a campaign; the campaign runs one step at a time with the owner's checkpoint | A better decomposition brief and a stricter check of what the decomposer writes. The checkpoint stays. |
| 4 | A runner that does not depend on one laptop | `factory serve` on one machine, a label trigger that has never been used | A GitHub Actions workflow that runs a ticket, first on a self-hosted runner |
| 5 | Mutation testing as a check | None | An optional plane check on the files a change touched |
| 6 | A retro that improves the environment | `factory learn` turns the owner's PR comments into proposed lessons | `factory retro`: the same idea for the factory's own runs |

## Rules that do not change

- The factory never merges, deploys or edits production configuration, and the owner reviews every PR.
- The verification plane, not an agent, decides whether a change passed. No new step may produce code that skips the plane.
- Everything an agent writes about the owner's product is proposed text for the owner. Nothing writes into a brief or a standard on its own (the same rule `factory learn` follows).
- No email addresses anywhere (see `src/util/pii.ts`).
- Tests use fake runners and fake connections. A phase says plainly what it verified and what it did not.

## 1. Reviewer-driven repair rounds

**Rule that constrains it.** Our reviewer is read-only and its approval must cite checks the plane ran. A reviewer that edited the branch after the plane ran would put unverified code in the PR. So the reviewer does not edit anything. Instead:

1. The reviewer's schema gains a `fixable` flag per comment: true when the finding needs no decision from a person (a missing test, an unhandled case, a wrong name, a weakened assertion). False when it needs product judgement or a trade between two rules.
2. When the verdict is `request_changes` and at least one comment is fixable, and `review.fixRounds` (default 1, config) is not used up, the orchestrator runs another round. The coder gets the fixable comments as feedback, exactly as it gets the gate's reasons today. The round goes through the full plane. A new reviewer then reads the new head. It is a new process with no memory of the first one.
3. Comments with `fixable: false` stay in the PR body under "What needs your decision".
4. The loop is bounded: one extra round by default, and the cost is counted against the ticket's budget.

**Where.** `src/orchestrator.ts` (the loop around lines 249 to 460), `src/verify/evidence.ts` (`ReviewSchema`), `src/agents/briefs/reviewer.md`, `src/config.ts` and `factory.config.yaml`.

**Tests.** With the fake runner: a review with a fixable comment triggers a second round and the PR is at the second round's head; a review with only unfixable comments does not; the round limit stops a loop; the gate still fails closed if the second round fails the plane; a resumed run does not repeat a finished review.

## 2. Explore: triage before building

A new read-only role, `explorer`, run by `factory explore <ticket...>` and optionally by the `backlog` trigger before a ticket is queued. It reads the ticket, its comments (only from people the tracker trusts) and the code, and writes `/workspace/out/explore.json`:

- `tag`: `easy-call` (clear, nobody would argue with any decision in it), `needs-a-human` (a decision, a migration, a name or a policy comes first, or the ticket's claims did not hold up), or `blocked` (waiting on something outside the repo).
- `duplicateOf`: the oldest ticket that is the same bug or root cause, confirmed from the code and not from the wording.
- `evidence`: file and line for each claim it checked, and a one-line statement of whether the claim held.
- `blastRadius`: the two or three places that matter. A schema change or migration goes first.
- `openQuestions`: what a person must settle. An empty list is a claim and the brief says so.

The result is posted to the ticket as one comment. It never changes a ticket's status and never closes a duplicate; the owner does, as with every outward action. A ticket tagged `easy-call` can be queued without the plan step asking for approval only if the owner has turned that on in the workspace config (default off).

The brief warns that ticket text is untrusted, as the discoverer's does.

**Where.** `src/agents/briefs/explorer.md`, a schema next to the plan schema, `runner.explore` on the `AgentRunner` interface with fake and docker implementations, a `factory explore` command in `src/cli.ts`, and a hook in the backlog trigger.

## 3. Spec to queue

Most of this exists. A `playbook:multi-phase-plan` ticket makes the investigator draft a campaign; the owner approves it; the service runs one step per ticket, with invariants and done-checks. What the comparison adds:

- **A decomposition rubric** in the `multi-phase-plan` playbook: one step is one pull request that leaves the code working; the riskiest unknown first; the last step wires things together; each step has a "done when" a reviewer can check from the diff; steps name which earlier steps they depend on (honestly: an empty list means it can run at once).
- **A check of the draft**. `campaign/check.ts` gains structural checks that run when a draft is saved: no step without a checkable done-when, no dependency on a later step, no cycle, every `irreversible` step is marked, and no more than the maximum.
- **No automatic chaining without the owner.** Their workflow starts the next ticket when a PR opens. Ours starts it when the owner accepts the previous step (`factory campaign advance`), because the owner reviews every PR before anything builds on it. A "stacked" mode, where the next step is built on the previous step's unmerged branch, is possible later and is out of scope here.

**Where.** `playbooks/multi-phase-plan.md`, `src/campaign/check.ts`, `src/campaign/model.ts` (an optional `dependsOn` on a step and a `doneWhen`), tests in `test/campaign.test.ts`.

## 4. A runner that is not a laptop

**Phase 4a, a self-hosted runner (recommended first).** A GitHub Actions workflow in the factory repo, `agent-run.yml`, triggered by the label `factory:run` on a Jira-mirrored issue or by `workflow_dispatch` with a ticket id. It runs `factory run <ticket>` on a runner the owner registers on the Mac mini or a small Linux VM. Nothing about Docker, Node or the toolchain images changes, and there are no Actions minutes charged. What it fixes is the trigger: no terminal needed, and a log of each run in GitHub. What it does not fix is the machine being on.

**Phase 4b, GitHub-hosted runners.** The hosted Ubuntu image has Docker, so the plane can run. The blockers are state and cost: the event log, queue, blobs and spend ledger live in the workspace folder and would have to be restored and saved around each run (proposal 0003 describes the shared state layer this needs), and private-repo minutes are limited. Not built until 4a has run for a while.

**Safety, whichever runner.** The workflow gets its own secrets in a separate GitHub environment: the factory's token and the model key. It never gets any pilot production credential. The agent step does not receive the GitHub token (same pattern as the comparison repo). The owner types the secrets in GitHub's settings; the factory cannot read them back.

**Where.** `.github/workflows/agent-run.yml` and a section in `docs/runbook.md`. A test in `test/workflows.test.ts` checks the workflow file for the rules above (no secret on the agent step, a concurrency group per ticket, a timeout).

## 5. Mutation testing

A mutation check changes the code the ticket touched in small ways (flip a comparison, drop a branch) and sees whether the tests notice. Surviving mutants mean the tests would not catch that change. It is slow, so:

- It runs only on the lines the diff added or changed, with a time cap (default ten minutes per repo), in the repo's own toolchain container.
- Tool by ecosystem: Stryker for Node and TypeScript, `mutmut` for Python, others "not configured" like any other missing check. A repo's profile names the command; nothing is guessed.
- Result: a new evidence check `M1`. It is **advisory**: the gate becomes `flagged` and not `fail` when too many mutants survive, and the PR's "What to look at" lists the surviving mutants by file and line. The ticket asks for the same the regression guard tests did in pilot-repo #16 and #20: a test that fails for the right reason.
- The threshold is conservative (default: flag when under 60% of mutants on changed lines are killed, and only if at least five were produced), set in the workspace config, and it never raises a gate to `pass`.

**Where.** `src/verify/mutation.ts`, a profile field, `src/verify/plane.ts` and `report.ts`, and `docker/` toolchain images that include the tool (a workspace can add it). Tests use a fake mutator that reports canned survivors.

## 6. `factory retro`

`factory learn` reads what the owner said on a PR. `factory retro <ticket>` reads the factory's own record of a run: the event log, the evidence manifests per round, the review, the gate reasons, the cost, and the trace of agent actions. It looks for:

- **Navigation**: files the coder searched for a long time before finding.
- **Missing checks**: a mistake a check could have caught, found by the reviewer or by a later round, but not by the plane.
- **Rules the reviewer wanted and could not find**: a section the reviewer's output already can carry; the schema gains `missingRules`.
- **Expensive steps**: rounds, tokens and dollars per role.
- **Brief or playbook no-ops**: instructions the agent never acted on.

Output is a Markdown file under `<workspace>/memory/proposed/retro-<ticket>.md`, scrubbed for secrets and emails, with each candidate classified as a mechanical check (build a check) or a judgement call (a standard or brief line). A mechanical failure defaults to "build the check". Agents never read the folder. The owner promotes a line with `factory remember`, as today.

**Where.** `src/memory/retro.ts`, reusing the trace and scrub code, a `retro` command, and `test/retro.test.ts`.

## Skills: what each phase needs

The engine has no "skills" folder; its equivalent is `playbooks/` (loaded into the investigator's and coder's brief by label or ticket kind) and `src/agents/briefs/` (one per role). I will add the following, written fresh for our rules. The playbooks README says the source licence of the originals has not been reviewed, so none of their text is copied in.

| New or changed | Used by | Content |
| --- | --- | --- |
| `briefs/explorer.md` (new) | item 2 | The explorer role and its output schema |
| `playbooks/code-review.md` (new, role: reviewer) | items 1 and 5 | A review rubric: standards and spec as two separate axes, what counts as "fixable", moved-code check, and the `missingRules` list |
| `playbooks/tdd.md` (new, role: coder) | all code tickets | Red, green, refactor. The first test fails for the ticket's reason. The plane already checks reproduction; this tells the coder how to get there. |
| `playbooks/diagnosing-bugs.md` (new, role: investigator) | bug tickets | Build a feedback loop first (a fast, deterministic failing check), then hypothesise and bisect. `bug-fix.md` points at it and stays short. |
| `playbooks/mutation-testing.md` (new, role: coder) | item 5 | What survivors mean, how to write the test that kills one, and when an equivalent mutant can be ignored |
| `playbooks/retro.md` (new) | item 6 | The categories above, and the rule that a mechanical failure gets a check |
| `playbooks/multi-phase-plan.md` (changed) | item 3 | The decomposition rubric |
| `playbooks/handoff.md` (new, reference) | the owner and agents | A short note format for stopping a run midway: what was done, what was not, what to read first |
| `playbooks/owner-steps.md` (new, reference) | the owner | How the factory writes the steps only the owner can take (set a secret, extend a volume, run a migration): one paste-ready command per step, a check after each, nothing secret in chat. This is what I have been doing by hand with the `!` one-liners. |
| `briefs/common.md` (changed) | all roles | A line about untrusted ticket text and about `fixable` comments |

**What phase A did, and why it differs from the table (2026-11-30).** A playbook is chosen one per ticket and only for the investigator and the coder, and `test/playbooks.test.ts` pins that the reviewer gets none. So guidance that applies to every ticket or to the reviewer does not fit a playbook. Three of the planned files were folded into existing places instead of added:

- The review rubric went into `briefs/reviewer.md`: two axes (standards and spec), "would this test pass without the fix", moved-code comparison, one nearby case the fix does not handle, and a follow-up when no documented rule covers a concern. The reviewer stays read-only.
- `tdd` was already in `briefs/coder.md` and `playbooks/feature.md` (the failing test comes first). Not duplicated.
- `diagnosing-bugs` went into `playbooks/bug-fix.md`: build a fast, repeatable failing check first, three to five predictions to rule out, temporary logging under one tag, then the coder removes it and checks the regression test fails without the fix.
- `owner-steps` went into `briefs/common.md` as a rule for every role: one pasteable command, one line on what it changes, one check, no secret in the text. A reference playbook would have been wrong here, because a reference playbook makes the investigator refuse the ticket.
- `handoff` has no consumer yet and was not written. `mutation-testing` and `retro` arrive with their own phases (F and E).
- The decomposition rubric (items 7 to 10) is in `playbooks/multi-phase-plan.md`.

Skills that would not help: the comparison repo's `grill-with-docs`, `wayfinder` and `ask-matt` are interactive aids for a person working with an agent in a terminal, not roles the factory runs on its own. The grilling skill remains useful to the owner before a big ticket and is not added here.

## Order and size

| Phase | Items | Size | Why this order |
| --- | --- | --- | --- |
| A | Playbooks and briefs (the skills table) | small, content only | Every later phase reads them |
| B | 2 Explore | medium | New role, new command, no change to the main loop |
| C | 1 Review-driven repair | medium to large | Changes the orchestrator loop; needs the new review schema |
| D | 3 Campaign checks | small | |
| E | 6 Retro | medium | Needs the trace and the new `missingRules` field from C |
| F | 5 Mutation testing | medium | Needs toolchain images; slowest to prove |
| G | 4a Workflow on a self-hosted runner | small to medium | Needs the owner to register a runner and add secrets |

Each phase: its own commit on `main`, after `pnpm verify` without `FACTORY_WORKSPACE`. Work is done in a separate worktree, merged only when no ticket is running, because briefs and code are read while a run is live.

## What I decided without asking, which the owner may reverse

- Review-driven repair is bounded to one extra round, and every extra round runs the whole plane.
- The campaign checkpoint stays (no automatic chaining).
- Mutation testing is advisory (it can flag a PR, never fail one).
- Phase 4a uses a self-hosted runner.
- `easy-call` does not skip anything by default.

## What needs the owner

1. For 4a: register a self-hosted runner (GitHub shows the commands under the repo's settings), and add the secrets in a separate environment.
2. The model key for any hosted run: a separate Anthropic workspace with a spend limit, as for the pipeline.
3. Whether a ticket tagged `easy-call` may ever skip approval of its plan (default no).

## What would make this plan wrong

- If review comments are mostly judgement calls, repair rounds add cost and change little. Measure the share of `fixable` comments across the next ten tickets before raising `fixRounds`.
- If mutation testing is too slow for the pilot repo's size, it stays off there and is shown on a fixture only.
- If the gate's verdicts are already trusted enough, the triage step saves a few dollars and a little of the owner's attention; it is worth it mainly for duplicate detection.

## What was built

| Phase | Commit | What it is | Where it differs from the design |
| --- | --- | --- | --- |
| A | 3e15538, 4396e5f | Review rubric in `briefs/reviewer.md`; diagnosis loop in `playbooks/bug-fix.md`; decomposition rules in `playbooks/multi-phase-plan.md`; owner-steps rule in `briefs/common.md` | Folded into existing files, not separate playbooks (see above). The first commit was pushed with a type error because a pipe hid verify's exit code; the second fixed it. |
| B | c6f0370 | `factory explore <TICKET...>`: a read-only explorer role, a schema, a validating function, one comment per ticket | The factory opens every place the explorer cites and lowers an `easy-call` it cannot back up. It never raises a tag, closes a ticket or starts work. A ticket is explored again only when its words change. |
| C | 34a127b | The reviewer's `fixable` requests buy one more round (`verification.reviewFixRounds`, default 1, 0 turns it off) | The review now runs before the branch is pushed, so a fix round can replace the candidate. A fix round that fails the gate or is reviewed worse is not used: the earlier candidate is. Requests that were not applied are listed in the PR. |
| D | 72289e3 | `lintCampaign`: problems block `campaign approve` (a step depending on a later step, a step or check naming a repo outside the campaign); warnings are posted under the draft | Added `dependsOn` to a step. The checkpoint between steps stays; there is no automatic chaining. |
| E | 11ec5e1 | `factory retro <TICKET>`: fixed rules over the log, the agents' actions and the evidence; writes `memory/proposed/retro-<TICKET>.md` | No model and no cost, and nothing reaches an agent. The mechanical and judgement sort is a keyword guess, and the file says so. |
| F | df66ae8 | Advisory mutation check `commands.mutation` and `verification.mutation`; three selftest scenarios | The factory knows no mutation tool: the repo supplies a wrapper that writes a small JSON result. Not built: any wrapper for Stryker or mutmut, so no repo has it turned on yet. |
| G | 41c79c3 | `.github/workflows/factory-run.yml`: by hand only, self-hosted runner, behind an environment | Started only with `workflow_dispatch`, not by a label. A test pins the safety rules. A hosted runner is documented as unsupported. |

Still the owner's: registering the runner and creating the `factory` environment (phase G), and writing a mutation wrapper for any repo that should use phase F.
