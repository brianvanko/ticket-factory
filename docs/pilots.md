# Pilots: where the factory has been proved

The factory itself is generic: its code, playbooks, skills and docs name no project, and everything about a project (its repos, how to
run them, its stack, its hidden cases, its profile) lives in that project's **workspace**, outside this repository. This page is the one
place that says which projects it has been run on and what came of it. Update the numbers here, not in the README or the capabilities page.

## The pilot (a real project)

A private Python backend with a Next.js dashboard and a Postgres database, worked on with real Jira and real GitHub, as of 2026-12-01.

- 31 tickets as of the first real batch: 23 reached an open draft PR (bug fixes, job reliability work, a primitive map, a README change),
  4 stopped at the gate, 2 were stopped by a patch rejected twice, 1 waited for an answer and 1 never started. The owner reviewed and
  merged the fixes. Later work added vulnerability fixes (including a critical authorization bypass found by a read-only audit), the
  first real-Postgres checks, and the first scheduled runs.
- A ticket costs about $0.50 to $5; one large ticket spent $5.33 against its $5 cap (`--budget` raises the cap for one run).
- Quality record: `factory outcomes` (82% of the 22 PRs the owner decided were merged as opened, as of 2026-12-02).
- Real use found real bugs in the engine, since fixed (a fix round that could not start discarded a passed candidate; a direct run
  ignored the owner's answer on Jira; a resumed campaign step replayed its recorded failure).
- No backtest has run: the pilot's history has too few closed bugs, so the false-green rate is unmeasured.

## The test bed (three stand-in repos)

A small multi-repo shop (a web app and API, a pricing service and an inventory service) built to test verification tooling. It holds no
real data. It was used to show the engine on a second codebase and a multi-repo stack: a full stack with seeded data, hidden cases,
OpenAPI contract checks, an agent-written feature, component and migration campaign, and a first real GitHub pull request.

## Why this page exists

Anything specific to one project in the engine repo is a bug: it makes the factory harder to point at a different project (for
example a work project). If you find a project's name in `src/`, `docker/`, `skills/`, `playbooks/` or the main docs, move it to a
workspace or to this page. `test/generic.test.ts` fails when one appears in code.
