# factory

Thin outer loop for a multi-repo software factory. Read README.md for the design.
Started as a copy of an earlier prototype (now archived). Where it is going: `docs/roadmap.md`.

## Project rules

- Scope for v1 is ticket in, verified change out, on the owner's own repos, single user, on one Mac in Docker.
- Agents and tests only ever see code and synthetic seed data. No production credential, `.env` file or real database enters an agent container, the stack or the cache. The verification plane builds its environment with `planeEnv` (`src/verify/env.ts`): an allowlist of ordinary host variables plus the stack's synthetic values, never `process.env` as a whole. It refuses to run if a variable's name or value looks like a real credential. Never pass `process.env` to a plane command.
- The factory force-pushes in exactly one place: `src/prset/push.ts` replaces its own `factory/*` branch for a repair round, with `--force-with-lease` against the commit it just read. Do not add another force-push.
- Autonomous merges go only to an integration branch that does not deploy (`factory-integration`). Promotion to a deploying branch such as `main` is a human step until the backtest says otherwise.
- Never autonomous: production deploys, database migrations, deleting branches, files outside the diff or data, force-pushes or history rewrites, secrets, CI or deploy config, dependency changes without a flag.
- Before every autonomous merge, tag the previous commit `restore/<ticket>-<time>`. `CodeHost.integrate` does this, and refuses `main`/`master`. A failed post-merge CI check opens revert PRs (a person merges them). Autonomy is off unless `autonomy.integrationBranch` is set.
- Server and database snapshots are not the factory's job. They rely on the owner's existing production backups.
- Real runs against Jira or GitHub happen only through an explicit `factory run` on the pilot's scratch project and private repos. Tests, `selftest` and `backtest` never do.
- The earlier agent kit this project grew out of is retired and is not modified from here. Its rules are re-implemented in this repo as tested code.
- This repository is generic: nothing here may name a project it works on. Project facts live in that project's workspace; the only page that names projects is `docs/pilots.md`. `test/generic.test.ts` enforces it for code.

- Verify every change with `pnpm verify` (typecheck, lint, unit tests). `.github/workflows/ci.yml` runs the same command.
- After touching `src/verify/`, `stack/`, `sealed/` or `verification/`, also run `pnpm factory selftest`. It needs Docker.
- The orchestrator holds no model reasoning. Models are reached only through `AgentRunner` (`src/agents/runner.ts`).
- Every side effect goes through `log.once(key, ...)` in `src/orchestrator.ts`, or in `src/ticket-context.ts` for the steps that read a ticket before planning (attachments, Figma, MCP). Never rename an existing key: they are persisted in real event logs and a crash-resume replays them. A step that creates something outside the log (a PR, a comment) uses `log.onceEffect` with a `find` that looks for it first, so a crash between the call and the log write is recovered, never repeated.
- One worker per ticket: `runTicket` takes a lease and heartbeats it. Do not bypass it, and do not add long steps that skip the `stillHeld()` checkpoints.
- Any GitHub list read that a merge depends on goes through `JsonApi.paginate`, which refuses a partial list. Never read the first page and assume it is all.
- A patch from an agent is untrusted data. Nothing reads it before `validatePatch`.
- A PR head may be the verified commit plus one factory commit that adds only the evidence folder (`evidence.dir`). Never compare a PR head with the verified sha using `===` where that matters (merge, mergeable, republish, outcomes): use `codehost.headIsVerified`, which reads git (`src/prset/evidence-integrity.ts`). Only the publish step writes that folder; `validatePatch` refuses an agent patch that touches it.
- Only commands the verification plane ran itself count as evidence. Never copy an agent's claim into the manifest.
- Sealed case content must not reach logs, the manifest, feedback to coders, or the cache. Counts and case numbers only.
- No investigating or coding agent ever sees or writes sealed cases. The discover step may DRAFT them, into a quarantine folder `<workspace>/sealed/proposed/<repo>/`, which no coding agent can read and the plane never runs. A draft counts only after the owner approves it. Only `factory sealed approve` and `factory sealed reject` (`src/sealed/commands.ts`) move or delete a draft. `test/sealed-quarantine.test.ts` pins this.
- Never mount `sealed/`, the state directory or the Docker socket into an agent container.
- Do not weaken a selftest scenario to make it pass. Fix the gate.
- External adapters (`src/intake/jira.ts`, `src/prset/github.ts`) are tested with a fake HTTP layer only (`test/adapters.test.ts`). Never point a test, the selftest or a backtest at a real tracker or code host.
- A journey is data. Do not add a step kind that runs script in the page or on the host.
- A journey that could not run is "not run", never "failed". Keep that distinction when touching the runner or `StackSession.journeys`.
- State lives in `.factory/` and is disposable, except `events.db`, which is append-only.
