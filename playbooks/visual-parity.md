---
name: visual-parity
status: reference
needs: an image-diff check in the verification plane; screenshots exist but are not compared yet
roles: [investigator, coder]
use-when: prove a UI rewrite matches a baseline by image diff
inspired-by: pstack poteto-mode/playbooks/visual-parity.md
---
# Playbook: visual parity (UI looks the same after the change)

The baseline is the spec, and the agent may not touch it. Equivalence is proven by image diff, not by eye.

1. Establish the baseline first: screenshots of each state of the current UI. No baseline, no parity claim. (A design that
   is meant to change the UI, linked as a Figma file in the story, is a reference for ui-feature, not a parity baseline.)
2. Hold these rules: do not edit the harness, do not edit the baseline, do not restructure a component just to make a diff
   pass. If the baseline looks wrong, stop and ask a person.
3. Migrate one component at a time. Shared pieces go first.
4. A nonzero diff is a failure. Investigate each changed pixel region.

Why this is reference only: the plane records screenshots but has no image-diff gate, and baselines would need to be
workspace-owned, sealed from the coder and approved by a person.
