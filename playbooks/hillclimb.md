---
name: hillclimb
status: reference
needs: a trusted metric harness in the workspace and a loop that keeps or reverts each attempt; not built yet
roles: [investigator, coder]
use-when: improve one measurable number by trial and measurement
inspired-by: pstack poteto-mode/playbooks/hillclimb.md
---
# Playbook: hillclimb (improve one measurable number)

One change, one measurement, keep or revert. Never stack untested changes. Never claim a win from reading code.

1. Before choosing the metric, find a case that reproduces the complaint. If none does, fix the repro first.
2. Fix one metric, which direction is better, and a stop predicate with a target and a limit on effort.
3. Build the measurement harness and prove it can tell a slow case from a fast one. Then freeze it. The harness is part of
   the proof and the coder may not edit it.
4. Log every attempt in a decision log: hypothesis, change, before, after, kept or reverted. Read it before each attempt.
5. Accept an attempt only when the metric moves past noise and the checks stay green. Otherwise revert it completely.
6. Stop when the predicate is met, or when the remaining ideas are marginal. Do not relax the predicate to meet it.

Why this is reference only: it needs a workspace-owned benchmark the plane can run before and after, and an unattended
loop with a spend cap. Neither exists yet.
