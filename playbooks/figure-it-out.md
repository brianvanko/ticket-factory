---
name: figure-it-out
status: active
roles: [investigator]
use-when: no other playbook fits this ticket, so the investigator designs a short procedure for it
inspired-by: pstack skills/figure-it-out
---
# Playbook: figure it out (design the procedure when no playbook fits)

Choose this only when none of the other playbooks describes the work, and say in `playbookWhy` what is different about this ticket.
You write the procedure yourself, in `plan.json` as `procedure`; the coder follows it as its playbook. It is not a reviewed playbook,
so the owner is told in the pull request that you designed it, and reads it. It does not relax any rule: the ground rules, protected
paths, the requirements list, the evidence rules and the reviewer all apply exactly as for any ticket.

A. Frame it. Do not start until you can state:
   - What "done" means as a check that can fail: a test, a journey, a command or a probe the verification plane can run, and the
     output that proves it. If you cannot name one, the work cannot be proved: set `needsInfo` instead of guessing.
   - The scope in rough numbers (files, services, steps) and what blocks it.
   - How strict to be. One-way steps (data migrations, schema changes, deploys, secrets) are never done by the factory: leave them
     for a person and say so. A reversible, low-risk step needs fewer gates than a wide-reaching one.

B. Design the procedure. Write it as `procedure`:
   - `steps`: small ordered steps that can each be checked, riskiest unknown first. Build the check before the change and capture
     what it says on the unchanged code, so the result reads "old value, new value".
   - `proves`: the checks the plane can run to show the change works. At least one must name a real test file, journey, command or
     probe. A reviewer's opinion or the coder's own claim is not a check.
   - `wontTouch`: what you will leave alone (other modules, configuration, dependencies, anything protected).
   - `risks`: what could go wrong and how a person would notice or undo it.

C. If the work is large, a migration, or needs more than one pull request, do not use this playbook: use `multi-phase-plan` or
   `migration`, which plan it as a campaign of reversible steps with the owner's checkpoint between them.

D. Work it as experiments. Each step: state the hypothesis, make the smallest change, measure it on the real artifact, keep it if it
   advanced and undo it if not. Inconclusive is not a pass. When something passes too easily, suspect the measurement before the
   system. If the check itself is wrong, fix it in its own change, never route around it.

E. Verify the whole against the definition of done from A. Turn any mistake that recurred into a check (a lint, a test, a script)
   instead of another written rule.
