# Playbooks

Short procedures the investigator and coder follow for a kind of work. `factory playbooks` lists them.

- **active**: loaded into the agent's brief. `bug-fix` (default for bugs), `feature` (default for features), `refactoring` (default for chores), `ui-feature` (label `ui`), `dependency-bump` (label `security-bump`), `perf-issue`, `primitive-map` (a one-time breakdown of a repo into documented primitives and draft ADRs), `investigation`, `multi-phase-plan`, `migration` (a campaign of reversible code-migration steps, with a codemod where the change is mechanical) and `component` (a new component built to the owner's spec; chosen automatically for `factory component new` tickets) (by label).
- **reference**: written down but not runnable yet. A ticket that asks for one gets a `needs-info` question instead of improvised work. Each file says what is missing.

Choose one with the ticket label `playbook:<name>`; otherwise the investigator chooses from an index built from these files (each file's `use-when:` line), or designs a procedure with `figure-it-out` when none fits; `agent.playbookChoice: label-only` turns that off and the ticket kind decides. The control labels `security-bump`, `security-fix` and `ui` keep their playbook whatever the agent says. See the runbook, "How a playbook is chosen". A workspace can add or replace a playbook in `<workspace>/playbooks/`. A person reviews every change to one, because it steers the agents.

These are adapted from the playbooks in P-Stack (`cursor/plugins`, folder `pstack/skills/poteto-mode/playbooks`), written fresh for the factory's rules: the plane verifies, nothing merges, PRs are drafts. The source licence has not been reviewed; do not copy the originals' text in.
