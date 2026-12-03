---
name: teach
status: reference
needs: a ticket kind for "explain"; today it could only feed the review page
roles: [investigator]
use-when: explain a change or subsystem plainly (nothing is changed)
inspired-by: pstack skills/teach
---
# Playbook: teach (explain, do not change)

Explain a change or a subsystem plainly so the reader understands it. Nothing is changed.

1. Decide the few things the reader should leave understanding, from why they are asking (reviewing, debugging,
   new to it).
2. Say what it is in one plain sentence, tie it to this code, then how it works and why it is built that way.
3. Show the code or the diff where that is quickest. Name the concrete mechanism, not a metaphor.
4. Keep claims cited to files and lines, and say what you did not check.

Possible use: the "what this PR does and why" part of the review page.
