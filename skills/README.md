# Skills for the sandbox agents

Agent Skills (a folder with a `SKILL.md`, the agentskills.io format Claude Code reads) offered to the **investigator** and the **coder**
when `agent.skills.enabled` is on (off by default). The **reviewer gets none**, so its view of a change stays independent. They are
instructions only: no scripts, no executable files, no data files. `factory skills` lists them; `factory doctor` checks them.
How they differ from playbooks, how to add one and how to update the vendored set: `docs/runbook.md`, "Skills for agents".

## Where skills come from

| Source | Folder | Notes |
| --- | --- | --- |
| generated | built in code | `factory-plan-json`, `factory-coder-notes`, `factory-evidence-rules` quote the briefs and the multi-phase playbook, and `factory-playbooks` is a router built from `playbooks/`, so none of them can drift from the rule they quote |
| factory | `skills/<name>/` | written for this project (none yet) |
| vendored | `skills/vendor/pstack/<name>/` | copied byte for byte from pstack, pinned and hashed in `skills.lock.json` (provenance and licence in `vendor/pstack/SOURCE.md`) |
| vendored | `skills/vendor/mattpocock/<name>/` | the same for Matt Pocock's skills (`vendor/mattpocock/SOURCE.md`); each source has its own pinned commit in the lock, and a name may come from one source only |
| workspace | `<workspace>/skills/<name>/` | the owner's own, replacing any of the above by name; reviewed by a person before it is committed |

`skills.roles.json` says which role each vendored skill is offered to.

## The router, and pstack's poteto-mode

pstack keeps its playbooks inside one skill, `poteto-mode`, whose `SKILL.md` says to match the task to a playbook and open
`playbooks/<title>.md` only then. `factory-playbooks` follows the same idea: a short router, one reference file per playbook that fits the
role, opened one at a time. The playbook the ticket's label or kind chose stays pasted in the brief as the primary procedure and the source
of truth for the rules. A playbook marked `status: reference` is listed as not runnable and gets no file. `poteto-mode` itself is **not**
vendored: it is written for Cursor and ships a script (`scripts/bootstrap.ts`), and scripts are not allowed here.

## Vendored from pstack (commit `9e1b31e7a05b`)

| Skill | Offered to | Why it is here |
| --- | --- | --- |
| `tdd` | investigator, coder | Failing test first, run it, fix, rerun: the same order the coder brief already requires, with the cases where a test is impractical |
| `principle-prove-it-works` | investigator, coder | Verify against the real artifact, not a proxy: the habit the evidence rules ask for |
| `principle-fix-root-causes` | investigator, coder | Trace the symptom to the first wrong decision; a guard is a fix only for a legitimate state |
| `principle-sequence-verifiable-units` | investigator, coder | Small units that each end in a checkable state: what a good campaign plan and a good commit order look like |
| `principle-subtract-before-you-add` | investigator, coder | Remove first, then build: keeps a change small |
| `principle-test-behavior-not-implementation` | coder | Two imagined edits to judge a test: it must fail when behaviour breaks and survive an internal change |
| `typescript-best-practices` (+ `references/patterns.md`) | coder | Most of the pilot repos are TypeScript |
| `principle-type-system-discipline` | coder | The TypeScript skill points at it |
| `principle-boundary-discipline` | coder | The TypeScript skill points at it |

## Left out of pstack, and why

| Skill | Reason |
| --- | --- |
| `figure-it-out` | Needs `poteto-mode`, `architect`, `arena`, `show-me-your-work` and subagents; the factory's `figure-it-out` playbook already covers its job |
| `interrogate` | Runs adversaries as subagents in worktrees through `arena` |
| `blast-radius` | Calls `how`, `why`, `unslop` and `arena`; spawns subagents |
| `no-comments` | Spawns a subagent and calls `/architect` and `/why` |
| `technical-writing` | Hands off to `unslop`, which is not vendored, and sets a tab-indent rule that conflicts with a repo's own style |
| `show-me-your-work` | Ships `scripts/log.sh`: no scripts |
| every other pstack skill | Not chosen: they need subagents, other pstack skills, Cursor-only tools or the network |

## Vendored from Matt Pocock's skills (commit `fe3b143d813e`)

| Skill | Offered to | Why it is here |
| --- | --- | --- |
| `diagnosing-bugs` | investigator, coder | Build a red-capable feedback loop first, minimise, rank falsifiable hypotheses, regression test at a real seam, tagged debug logs removed at the end. Its asks of a human ("show the list to the user", "ask the user when you cannot build a loop") are non-blocking or end in the plan's "cannot be done safely" path; the `scripts/hitl-loop.template.sh` it names is not copied |
| `writing-for-agents` | coder | For a ticket that edits a skill, `AGENTS.md` or a brief: context pointers, what to keep in the file and what to put behind a pointer. It links `SKILL-MECHANICS.md`, which sits beside it and is copied too |

## Left out of Matt Pocock's skills, and why

| Skill | Reason |
| --- | --- |
| `tdd` | Overlaps pstack's `tdd`, and **pstack's is the one offered**: Pocock's says "confirm the seams with the user" before any test, and there is no human to confirm in the sandbox; it also leans on `code-review` and `codebase-design`. Two `tdd` skills would also compete for the same trigger |
| `code-review` | Excluded for every sandbox agent: it runs sub-agents, and the reviewer is skill-free by design so its judgement stays independent |
| `codebase-design` | Its second file, `DESIGN-IT-TWICE.md`, spawns parallel sub-agents, and its main file points to it |
| `domain-modeling` | An interview with the user that edits `GLOSSARY.md` and ADRs as it goes |
| `grilling`, `grill-me`, `grill-with-docs`, `wait-what`, `to-questionnaire`, `teach` | Conversations with a person; there is none |
| `to-spec`, `to-tickets`, `triage`, `wayfinder` | Publish to an issue tracker (the network); the factory's intake owns tickets |
| `implement`, `implement-spec` | Fetch tickets from a tracker, spawn sub-agents, commit and call `code-review` |
| `improve-codebase-architecture`, `prototype`, `research` | Grill the user, spawn sub-agents or a background agent, or write a throwaway branch |
| `pr`, `retro`, `handoff`, `wizard`, `ask-matt`, `setup-matt-pocock-skills` | The factory writes its own PR text and handoffs; these edit settings or project files, or are for a person |
| `in-progress/*`, `misc/*` | Unfinished or about git hooks and project setup: they edit settings and CI |

When two sources have a skill of the same name, only one is vendored. If both ever are, the loader refuses the second and says so.

## What an agent receives

Not the file as it is here. Claude Code gives a local skill real powers (an `allowed-tools` grant, hooks, a model override, and shell
commands written as `!` followed by a backtick command that run when the skill loads), so the loader refuses any skill with such a command
in its text and writes a copy that keeps only `name` and `description` in the frontmatter, with the body unchanged. pstack marks its skills
`disable-model-invocation: true` (for use by typing `/name`); that field is dropped, so the model may choose a skill by its description.
