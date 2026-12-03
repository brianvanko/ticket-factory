---
name: investigation
status: active
roles: [investigator]
use-when: the ticket asks a question or a decision and no code should change
inspired-by: pstack poteto-mode/playbooks/investigation.md
---
# Playbook: investigation (read-only)

The ticket asks a question or a decision. No code changes. The output is an answer a person can act on.

1. Trace the code the question is about. For "why is it like this", look at the history and the tests as well.
2. Set `repos` to `[]` and `needsInfo` to the answer, written as: what you found, where (file and line), how sure you are
   and why, and what a person must decide or check. Put the mechanism in `rootCause`. Leave `repro` out.
3. For a choice between options, give a short table of options and tradeoffs and a recommendation.
4. Say what you could not verify. A confident answer you did not check is worse than "unknown".
