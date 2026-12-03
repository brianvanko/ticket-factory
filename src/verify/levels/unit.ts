import { type RunOptions, type Side } from '../check-runner.js';
import { type Check } from '../evidence.js';
import { isConfigured } from '../ladder.js';
import { passedPostgresRun } from '../postgres-outcome.js';
import { ThrowawayPostgres } from '../postgres.js';
import { type PlaneRun, type Repo } from './context.js';

/** L1: unit tests, and once they pass the repo's tests that need a real Postgres (P1). */
export function unitLevel(run: PlaneRun): Promise<boolean> {
  const { changed } = run;
  const checkRunner = run.runner;
  return run.level(
    'L1',
    async () => {
      const checks: Check[] = [];
      if (changed.some((r) => !isConfigured(r.cfg.commands.l1))) return checks;
      for (const r of changed) {
        const unit = (await checkRunner.check({ id: `L1:${r.name}:unit`, repo: r, command: r.cfg.commands.l1, baseline: 'compare' })).check;
        checks.push(unit);
        // P1: the repo's tests that need a real Postgres, once its unit tests pass. A failure counts like a unit-test failure.
        if (unit.passed && r.cfg.commands.postgres && isConfigured(r.cfg.commands.postgres)) checks.push(...(await postgresChecks(run, r, r.cfg.commands.postgres)));
      }
      return checks;
    },
    run.notConfiguredNote(changed, 'l1', 'unit tests') ?? 'no repos changed',
  );
}

/**
 * P1: runs `commands.postgres` against a throwaway Postgres (see `postgres.ts`). The candidate runs first; if it fails, the base commits
 * run the same command on a fresh database, so a failure that was already there is told apart from one the change caused, exactly as
 * for L1. A database that could not start is a flag, never a failed check: nothing was learned about the change.
 */
export async function postgresChecks(run: PlaneRun, r: Repo, command: string): Promise<Check[]> {
  const { flags } = run;
  const { config } = run.ctx;
  const checkRunner = run.runner;
  const id = `P1:${r.name}:postgres`;
  const pgConfig = config.verification.postgres;
  const pg = new ThrowawayPostgres(pgConfig);
  const started = await pg.start();
  if (!started.ok) {
    await pg.stop();
    flags.push({ kind: 'postgres-not-run', repo: r.name, detail: `the tests that need a real Postgres were not run: ${started.reason}` });
    return [];
  }
  const opts = (side: Side): RunOptions => ({
    env: ThrowawayPostgres.fixedEnv(),
    runEnv: pg.env(),
    key: ['p1', pgConfig.image],
    timeoutMs: pgConfig.timeoutMinutes * 60_000,
    prepare: async () => {
      await pg.reset();
      await r.benches[side].joinNetwork(pg.network);
    },
  });
  try {
    // A failing candidate is run again on the base commits on a fresh database, so a failure that was already there is told apart.
    const verdict = await checkRunner.check({ id, repo: r, command, run: opts('cand'), baseline: 'compare', baselineRun: opts('base') });
    if (verdict.check.passed) {
      // Passing means tests ran and passed: a run that skipped everything or collected nothing is flagged, never counted as a pass.
      const done = passedPostgresRun(verdict.check, r.name, verdict.value.tail);
      flags.push(...done.flags);
      return [done.check];
    }
    return [verdict.check];
  } finally {
    await r.benches.cand.leaveNetwork(pg.network);
    await r.benches.base.leaveNetwork(pg.network);
    await pg.stop();
  }
}
