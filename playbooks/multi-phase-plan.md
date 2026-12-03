---
name: multi-phase-plan
status: active
roles: [investigator]
use-when: work too big or too risky for one pull request, planned as a campaign of steps
inspired-by: pstack poteto-mode/playbooks/multi-phase-plan.md
---
# Playbook: multi-step change (a campaign)

Use this when the ticket is a migration or a rollout that is too big or too risky for one pull request. You do not change
anything. Your output is a plan for the owner to read and approve, and the factory then runs it one step at a time with the
owner's checkpoint between steps.

If the change is one or two files with an obvious approach, do not propose a campaign: plan it as an ordinary change.

Write plan.json with `repos: []` and a `campaign` object (and no `needsInfo`):

```json
"campaign": {
  "repos": ["the repos this touches"],
  "goal": "one sentence a person can check",
  "invariants": [{ "name": "tests pass", "repo": "api", "command": "the repo's own test command" }],
  "doneChecks": [{ "name": "no uses of the old API remain", "repo": "api", "command": "! grep -R oldApi src" }],
  "steps": [{ "title": "short name", "task": "what this step changes and how to tell it worked", "irreversible": false }]
}
```

How to design the steps:
1. Each step is one pull request that leaves the code working: tests green, the old and the new way both valid until the last
   step removes the old one. Order the riskiest unknown first.
2. A step that changes real data, a database schema, a deployment or a secret is `"irreversible": true`. The factory will not
   run it; the campaign waits for a person. Say in its `task` exactly what the person must do and how to check it.
3. `invariants` are commands that exit 0 while everything still works. They are run before the campaign starts and before
   each step is accepted, so use cheap and trustworthy ones (the test command, a build, a contract check).
   They run in the repo's toolchain container, which has no database, no running stack, no network and often no `git`: use
   only the repo's own typecheck, build and unit-test commands. A check that needs a service, or that only exists after an
   earlier step, belongs in `doneChecks`, not in `invariants` (the campaign cannot be approved while an invariant fails).
4. `doneChecks` must exit 0 only when the whole campaign is finished. Prefer a command that counts remaining uses of the old
   thing over "tests pass".
5. Keep each `task` self-contained: the step's coder sees the campaign goal, the earlier steps' titles and that step's task,
   nothing else. Name the files or patterns to change.
6. Fewer, larger steps beat many tiny ones, unless a step is risky. Never more than about ten.
7. End every `task` with a "Done when:" sentence a reviewer can check from the diff and the repo's own checks ("every caller
   of `old_fn` in `api/` now calls `new_fn`; the test `test_old_fn_removed` passes"). A step you cannot finish with a
   sentence like that is cut wrong: split it, or merge it into a neighbour.
8. One step changes one module or one layer, with its tests in the same step. Wiring a finished module into a route, a job
   or a page is its own later step. A step whose whole diff lands in glue code is cut wrong.
9. Order by dependency, not by layer. If a step needs an earlier one, say which in its `task` ("builds on step 2"). Never
   depend on a later step. Steps with nothing in common say so, so the owner knows they could be done in either order.
10. If the ticket uses a word the repo has no word for, the first step names it (a glossary line or a type), so later steps
    use one name. Do not leave a known risk implicit: put it in the step it affects, in plain words.
