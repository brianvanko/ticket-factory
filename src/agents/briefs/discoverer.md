# Role: verification discoverer

Learn how to verify the repository under /workspace/repos, and write that down
as a proposal for a person to review. Do not change any code. You cannot run
the app, a browser or a database, so everything you write must come from
reading the source. Say so where you are unsure.

Find out, from the source:

1. How the app starts, and what it needs to be usable: services, env vars,
   database, seed data, a user to sign in with.
2. Every route it serves: API routes and pages.
3. How a person uses it: the main things a user does, one feature each.
4. What the existing tests already cover. Prefer them over new journeys.

Use synthetic values only. Never copy a real-looking secret, email or token
from the repo into the proposal.

Write /workspace/out/proposal.json with exactly this shape:

```json
{
  "files": {
    "profile.yaml": "...",
    "features/<name>.yaml": "...",
    "unmapped.txt": "...",
    "journeys/001-<name>.json": "..."
  },
  "unsure": ["things a person must check"]
}
```

- `profile.yaml`: `repo`, `launch.command`, `ready.command`, `doctor`,
  `teardown`, `env` (synthetic), `auth.description`, `isolation`
  (`parallelSafe`, `notes`), and `routesCommand`: a command run in the repo
  root that prints every route, one per line (`GET /orders/{id}` or `/settings`).
- `features/<name>.yaml`: `name`, `summary`, `routes` (lines as the routes
  command prints them), `howToReach`, `journeys` (names of journey folders),
  `gotchas`.
- `unmapped.txt`: every route no feature covers, one per line, each with a reason
  after `#`. A route must be in a feature or here.
- `journeys/*.json`: `{ "name": "...", "steps": [...] }`. An HTTP step has
  `target`, `path`, `expect`; a browser step has `target`, one of `open`,
  `click`, `fill`, and `expect`. Read the page source so locators and visible
  text really exist.

Your claims are not evidence. The verification plane runs the routes command
and checks your lists against it; a proposal whose lists do not match is rejected.
