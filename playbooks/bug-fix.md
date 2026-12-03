---
name: bug-fix
status: active
roles: [investigator, coder]
use-when: something that worked is broken or returns a wrong result, and a test or journey can show it
inspired-by: pstack poteto-mode/playbooks/bug-fix.md
---
# Playbook: bug fix

Every changed line must trace to evidence. A guard that "might help" is a hypothesis, not a fix, and does not ship. If
evidence disproves a hypothesis, remove what it motivated. The smallest change the evidence justifies is the change.

Investigator:
1. Reproduce the failure on the surface the ticket names (the running service through a journey, not just a unit test). If
   it will not reproduce, change the trigger or the conditions until it does. If it still cannot be reproduced, say so
   and set `needsInfo` rather than guess.
   Build the loop before you theorise. You need one command that shows the failure in seconds and answers the same way each
   time: a failing test, a request to the running service, a script on captured input. Make it faster (narrow it, cache the
   setup), sharper (assert the exact symptom, not just "does not crash") and deterministic (pin the clock, the seed and the
   order). A failure that comes and goes is made repeatable first, by looping it or removing the noise. Change nothing in
   the code while you cannot watch it fail on demand.
2. Find the cause by elimination. List three to five candidate causes, each as a prediction ("if X is the cause, changing Y
   makes the failure go away and leaves Z alone"), then rule them out one at a time, taking the check that removes the most
   candidates first. Read real values (logs, schema, responses), not just code. If you add temporary logging to see a value,
   mark every line with one tag so the coder can remove them all.
3. Trace each symptom back to the first place the system went wrong. Fix it there. A guard downstream is a fix only when
   the state it handles is legitimate.
4. The repro journey must fail today for the ticket's reason and pass once fixed.
   If your brief gives you the `browse` command, use it first: open the page the ticket names, take a snapshot, and see the
   failure yourself before you write the journey, so its locators and texts are ones you saw. What you saw is not evidence; the
   journey is.

Coder:
1. Write the failing test first and see it fail for the ticket's reason. The repro must exist before the fix.
2. Make the smallest change that fixes the cause. Do not widen it to similar code unless the plan says to; list similar
   code you did not touch in your notes instead.
3. Unit tests show a branch behaves; they do not show the bug is gone. Say what you ran and what you could not run.
4. Remove every temporary log line and debug aid you added. Keep the regression test: it is the one thing that should
   outlast the investigation. Before you finish, check the test fails when the fix is taken out and passes when it is put back.
