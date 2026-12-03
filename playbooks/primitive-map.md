---
name: primitive-map
status: active
roles: [investigator, coder]
use-when: a one-time breakdown of what a repo does, as pages and a map
---
# Playbook: primitive map

For a ticket that asks for a one-time breakdown of what a repo does: its **primitives** (capabilities such as "company
enrichment" or "outreach sending"), each documented with where it lives, how it is entered, what data it owns, the rules it
enforces and what it depends on, plus draft ADRs for decisions the code already shows. The result is documentation only.
Select it with the ticket label `playbook:primitive-map`.

The brief carries a **Repository skeleton** that the factory built from the tracked files: routes, tables, scripts, dashboard
pages, the most imported files and which tests import what. Those facts are exact. Start from them and do not contradict them.

The code shows what the system does, not why. The owner will read and correct every page. So say what you can show, say
"unclear" for what you cannot, and never fill a gap with a plausible reason.

Investigator:
1. Read the skeleton first. Group the repo into primitives by capability, using the signals it gives: a router and its
   repository, a table and the code that writes it, a folder of scripts that feed one table, a dashboard page and the routes
   it calls. A primitive has its own entry points and its own data. Shared plumbing (database access, HTTP retry, auth) is a
   primitive too if much code depends on it: the most imported files are the candidates.
2. Choose at most **10** primitives for this ticket, the ones the most code depends on or the most routes and tables belong to.
   List the rest by name in the plan so the next ticket can take them. One ticket that tries to document everything runs out of
   budget and writes shallow pages.
3. Write a single task for the repo: the numbered list of primitives with, for each, the files you expect it to cover, in the
   order to work. Say that nothing outside `docs/primitives/` and `docs/adr/` may change.
4. Set `kind` to `chore`, `targetLevel` to `L1`, and no `repro` (nothing is being fixed). `doneMeans`: each listed primitive has
   a page, the index lists them, `primitives.yaml` lists them, and every reference in the pages and the map exists in the repo.
5. If pages already exist under `docs/primitives/` but there is no `primitives.yaml`, plan only the map: read the pages and write
   the file from them, changing no page.
6. If the repo has no skeleton facts (no routes, tables or scripts found), say so and plan from the directory layout, but expect
   pages to be thinner.

Coder:
1. Work one primitive at a time, in the planned order. For each, open the files first, then write its page. Do not write a page
   from the skeleton alone.
2. Page: `docs/primitives/<slug>.md`, under about 120 lines, with these sections:
   - **Purpose**: what it is for, in plain words. Mark a purpose you inferred from names and code as "(inferred)".
   - **Where it lives**: the files, as `path` references.
   - **Entry points**: routes as `METHOD /path` with `path:line`, scripts, dashboard pages.
   - **Data it owns**: tables and the notable columns, with where each is defined (`path:line`).
   - **Rules it enforces**: each rule as one sentence with the `path:line` that enforces it and, when a test shows it, the test
     name. A rule with no test is listed under "Not covered".
   - **Depends on**: other primitives and outside services, from imports and settings.
   - **Not covered / unclear**: rules with no test, code whose purpose you could not tell, and questions for the owner.
3. Every claim carries a reference, and every reference must exist at this commit: a file or folder in backticks, `path:line`
   with a real line, `GET /path` for a route that is in the code, `name()` for a function that is in the repo. The plane checks
   each one and flags the pages that name something that is not there, so a guess costs you a flag and the owner's time.
   Do not cite a line number from memory: open the file and read it.
4. `docs/primitives/README.md`: an index with one line per primitive and a link to its page, the primitives not yet
   documented, the commit the map was built from, and one small Mermaid diagram of how the primitives depend on each other
   (nodes are primitive names, not files; at most 15 nodes).
5. ADRs: write at most **6** drafts in `docs/adr/NNNN-<slug>.md` (continue the numbering the repo already uses) for decisions
   the code visibly records: the database, the auth model, soft deletes, how jobs are queued. Each has Status
   "Inferred from the code; the owner must confirm", Context (what the code shows, with references), Decision (as visible),
   Consequences (only those the code shows), and "Why and alternatives: not known from the code". Never invent a reason or an
   alternative. Do not write an ADR for something you cannot point at.
6. `docs/primitives/primitives.yaml`: the machine-readable map. The factory uses it on every later PR to say which primitives
   the change touches, so it must be accurate and small. Exactly this shape:

   ```yaml
   version: 1
   groups:
     - id: api
       name: API
   primitives:
     - id: companies            # lowercase words joined by hyphens
       name: Companies
       group: api               # one of the group ids above
       summary: One sentence.
       code:                    # files or folders that own it; a folder ends in /
         - api/routers/companies.py
         - repositories/companies.py
       docs:
         - docs/primitives/companies.md
       adrs: []                 # paths of the ADRs you wrote that shape it
   invariants:                  # rules that must keep holding; only ones a page documents
     - id: soft-delete
       name: Companies are soft deleted
       summary: Deleting marks the row inactive; it stays.
       code:
         - repositories/companies.py
   ```

   Every path must exist. Give each file to the one primitive that owns it; where two overlap, the longer path wins. Do not
   list a test file or a generated file as `code`. List only the primitives you documented.
7. Do not change code, tests, configuration or any file outside `docs/primitives/` and `docs/adr/`. Do not delete anything.
8. If you run low on turns or budget, finish the pages you have, update the index, and list the remaining primitives as not yet
   documented. Complete pages are worth more than a long unfinished list.
9. In `out/evidence.json` set `shownBy` to the repo's own check you ran (a docs change should leave the unit tests as they were)
   and put every page you are unsure of, and every primitive you skipped, in `notProvenYet`.

Reply: the primitives you documented, the ones you left, and the places where the code did not say why.
