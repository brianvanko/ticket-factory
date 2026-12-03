---
name: refactoring
status: active
roles: [investigator, coder]
use-when: change structure without changing behaviour (a cleanup, a chore)
inspired-by: pstack poteto-mode/playbooks/refactoring.md
---
# Playbook: refactoring (structure changes, behavior does not)

If the cleanup turns up a missing feature or a real bug, split it out. Ship the structural change first against the
pinned behavior, and report the other finding in your notes.

Investigator:
1. Name the behavior contract: the routes, return values and side effects that must not change.
2. Say how the contract is pinned today. If an area has no pinning test, the first task is to write one (a
   characterization test of current behavior) before any structure moves. A type check or lint run is not a pin.
3. Plan small steps that each keep the pin green. State the target shape in one or two sentences.

Coder:
1. Write or confirm the pin first, and run it green before changing structure.
2. Remove dead code, one-caller wrappers and redundant checks first, then move to the new shape.
3. When you change an API, change every caller and delete the old one in the same change. No compatibility shims and no
   parallel old and new paths. Check each rename against the real files, since renames miss strings and docs.
4. Prove behavior is unchanged by running the pin and the repo checks, not by reading.
5. If the change does not make the code easier to read somewhere, do not ship it.
