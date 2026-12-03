---
name: feature
status: active
roles: [investigator, coder]
use-when: add behaviour (an endpoint, a job, a field, a rule) in one or more repos
inspired-by: pstack poteto-mode/playbooks/feature.md
---
# Playbook: feature

For a story that adds behaviour (an endpoint, a job, a field, a rule) in one repo or several. A feature's gate cannot pass
on its own checks: a person writes acceptance cases from the ticket's criteria, hidden from you, and the plane runs them.
So the criteria are the contract. Build exactly what they say, no less and no more.

Investigator:
1. Restate the goal as numbered acceptance criteria that can be seen from outside the code: a response, a stored value, a
   screen, a log line. If the ticket does not say what success looks like in terms someone else could write a test for, do
   not invent it: set `needsInfo` and ask the one question that settles it.
2. Trace the subsystem the feature belongs to. Name the existing modules, naming and patterns the change should follow.
   Extend what is there before adding a new abstraction; one new concept needs a reason in the plan.
3. Split the work by repo and keep it small. A provider (the API) is built before its consumers; write the contract the
   consumer relies on into the provider's task. Tasks that touch the same files stay in one task.
4. List what is out of scope. Schema and migrations, CI and deploy files, secrets and dependency changes are not yours to
   change. If the feature cannot work without one, set `needsInfo` and say which, rather than working around it.
5. Say what "done" means as something a command or a request can show, and which criterion each task covers.

Coder:
1. For each numbered criterion, write the test that shows it before the code that satisfies it, in the repo's own test
   style. A test that cannot fail does not count.
2. Follow the patterns the plan names. Do not add options, flags or generality the criteria do not ask for. Do not touch
   unrelated code, formatting or names.
3. Build in small steps and run the repo's checks after each: a green, small step is easier to review than one large one.
4. In `out/evidence.json` map every criterion to the test that shows it (`criteria`), list what you ran in `shownBy`, and
   put anything you could not run, or are unsure the criteria cover, in `notProvenYet`. Do not claim a criterion you
   did not test.
5. If the next brief shows a failed gate, read which level failed and why before changing anything. Fix that, not more.

Reply: what you built, which criterion each test shows, what you chose and why, and what is not proven.
