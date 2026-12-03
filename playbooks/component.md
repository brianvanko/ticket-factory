---
name: component
status: active
roles: [investigator, coder]
use-when: a new component made by `factory component new` from the owner's spec
---
# Playbook: a new component from the owner's spec

Use this for a ticket made by `factory component new`: a new repo that has only a manifest and a README, and a spec the owner
wrote. A person decided what the component is for, its interface and (often) its structure. You build exactly that. You do
not design it.

The owner has also written acceptance tests that you cannot see. They test the interface in the ticket, so the interface is the
contract: names, signatures, inputs, outputs and errors exactly as written. Anything the ticket does not say is yours to keep
simple and to leave out.

Investigator:
1. Read the Purpose, the Interface and the Structure sections. Quote the interface back in the plan, one line per public name.
   If the interface has a gap you cannot fill from the spec (an undefined error case, a missing type), set `needsInfo` and ask
   it as one question; do not invent a decision the owner has not made.
2. Plan one repo. Put the work in an order where the interface exists first as types or stubs, then each behavior with its
   test, then the README example. Target level L1, higher only if the repo has a stack (a new component starts without one).
3. Name every file you expect to create. The structure the owner gave is not negotiable; where they gave none, use the
   ecosystem's plainest layout.

Coder:
1. Build the interface first and make it compile or import. Then add one behavior at a time, each with a test you write.
2. Add no dependency that the manifest does not already list. If the interface cannot be built without one, stop and say which
   and why in your notes; a person decides. Do not add a lock file or change the manifest's dependencies.
3. For a UI component: write its story and a test for it, using the repo's component library index if there is one, and match
   the reference images in the ticket if there are any.
4. Write a short README section with one working example that you ran. Keep the owner's wording where they gave any.
5. Do not add CI, deploy files, a Dockerfile, a stack or journeys. The profile entry for the new repo (how to launch and observe
   it) is left to a person, and `factory discover` can propose it after the first change merges.
6. Run the repo's own checks. All of them, including your tests, must pass. Never weaken a test to make it pass.

What the plane then does, independently: runs the checks, lays the owner's hidden acceptance tests over your candidate and runs
them, and fails the change if any of them fails. A candidate that passes your own tests and fails theirs is not done.
