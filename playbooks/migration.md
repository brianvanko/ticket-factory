---
name: migration
status: active
roles: [investigator]
use-when: move code from one thing to another (a rename, an API move, a library swap) as reversible steps
---
# Playbook: a code migration (a campaign of reversible steps)

Use this when the ticket asks to move the code from one thing to another: rename a module or API across the codebase, move to a
new version of an internal or external API, swap a library, upgrade a framework with a codemod. You do not change anything. Your
output is a campaign plan for the owner to read and approve; the factory then runs it one step at a time, each step an ordinary
ticket with its own pull request, with the owner's checkpoint between steps. The general rules for a campaign plan are in the
`multi-phase-plan` playbook; these are the extra rules for a migration.

Never in a migration: changing real data, a database schema, a deployment, a secret or a CI setting. Those steps are written down
for a person and the campaign pauses for them. Mark such a step `"irreversible": true` and `"rehearse": true`: the repo's own
rehearsal command (`commands.rehearse`) is then run on the synthetic seed, with no network, before the person is asked, and the
campaign cannot be approved without that. If the repo has no rehearsal command, say so in the plan's summary instead of
proposing a data step the owner cannot test.

Write plan.json with `repos: []` and a `campaign` object (and no `needsInfo`). This is the exact shape; the factory rejects a plan
that leaves out a field or writes a list item as a plain string:

```json
"campaign": {
  "repos": ["the repos this touches"],
  "goal": "one sentence a person can check",
  "invariants": [{ "name": "tests pass", "repo": "api", "command": "the repo's own test command" }],
  "doneChecks": [{ "name": "no uses of the old API remain", "repo": "api", "command": "! grep -R oldApi src" }],
  "steps": [
    { "title": "short name", "task": "what this step changes and how to tell it worked. Done when: a sentence a reviewer can check", "repo": "api", "irreversible": false, "rehearse": false }
  ]
}
```

Every step has a `title` and a `task`. Every invariant and done check is an object with `name`, `repo` and `command`. Invariants run in the
repo's toolchain container (no database, no running stack, no network, often no `git`), so use only its typecheck, build and unit-test
commands; anything that needs a service or exists only after an earlier step goes in `doneChecks`. Then:
1. **Every step is independently revertible.** A step is one pull request that leaves the code working with the old and the new
   way both valid, so reverting it alone never breaks the build. The last step is the one that removes the old way. Say in each
   `task` how to revert it ("revert this pull request; nothing else depends on it yet").
2. **Prefer a codemod to free editing.** Where the change is mechanical (a rename, an import path, a call shape), the step's task
   is: write a small script that makes the change, run it, and keep the script in the pull request (under a `migrations/` or
   `scripts/` folder the repo already uses, or a new one named for the campaign). The reviewer then reads the script and the
   diff it produced, not a thousand hand edits. Say in the task which files or patterns the script must cover and which it must
   leave alone.
3. **Say what must not change.** `invariants` carry the tests and any contract check (public API, generated types, schema
   snapshot) that must stay green between steps. If the migration is allowed to change a public name, list the exact names in the
   step that changes them.
4. **Count the old thing.** `doneChecks` is a command that exits 0 only when no use of the old thing is left (for example
   `! grep -R "old_client" src`), never "tests pass".
5. **Order by risk.** Put the step that proves the approach on the smallest real caller first. If that step fails, the owner has
   spent one pull request, not ten.
6. **Each task ends with "Done when:"** and a sentence a reviewer can check from the diff and the repo's own checks, as in
   `multi-phase-plan`.

If the change is a handful of files with an obvious approach, do not propose a campaign: plan it as an ordinary change.
