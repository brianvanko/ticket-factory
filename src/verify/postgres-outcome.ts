import type { Flag } from './evidence.js';

/**
 * What a real-Postgres run (check P1) actually did, read from the runner's own summary lines. A repo's Postgres tests usually skip
 * themselves when no database is configured, and the runner then exits 0. "Passed" must mean tests ran and passed, so a run where
 * every test was skipped, or nothing was collected, is "did not run real Postgres tests": advisory, never a pass and never a failure.
 */
export interface PostgresOutcome {
  /** `ran`: at least one test passed. `all-skipped` and `none-collected` did not run real tests. `unknown`: the summary is not one this reads. */
  state: 'ran' | 'all-skipped' | 'none-collected' | 'unknown';
  passed: number;
  skipped: number;
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g');
const last = (text: string, re: RegExp): number | null => {
  const all = [...text.matchAll(re)];
  return all.length > 0 ? Number(all[all.length - 1]![1]) : null;
};

/** Reads pytest, vitest, jest and `go test -v` summaries. Only the end of the output is looked at, where the summary is. */
export function postgresOutcome(rawOutput: string): PostgresOutcome {
  const text = rawOutput.replace(ANSI, '').split('\n').slice(-60).join('\n');
  const goPassed = [...text.matchAll(/^\s*--- PASS:/gm)].length;
  const goSkipped = [...text.matchAll(/^\s*--- SKIP:/gm)].length;
  const passed = (last(text, /\b(\d+) passed\b/g) ?? 0) + goPassed;
  const skipped = (last(text, /\b(\d+) skipped\b/g) ?? 0) + goSkipped;
  if (passed > 0) return { state: 'ran', passed, skipped };
  if (skipped > 0) return { state: 'all-skipped', passed: 0, skipped };
  if (/\bno tests ran\b|\bcollected 0 items\b|\bno tests found\b|\[no tests to run\]|\bNo test files found\b/i.test(text)) return { state: 'none-collected', passed: 0, skipped: 0 };
  return { state: 'unknown', passed: 0, skipped: 0 };
}

/**
 * The check and flags for a real-Postgres run that exited 0. Passing means tests ran and passed: a run that skipped everything or
 * collected nothing keeps its check (it is not a failure) and gets the `postgres-not-run` flag. Skipped tests are noted either way.
 */
export function passedPostgresRun<C extends { note?: string }>(check: C, repo: string, rawTail: string): { check: C; flags: Flag[] } {
  const o = postgresOutcome(rawTail);
  const f = postgresNotRunFlag(repo, o);
  const noted = o.skipped > 0 ? { ...check, note: [check.note, `${o.skipped} test(s) skipped`].filter(Boolean).join('; ') } : check;
  return { check: noted, flags: f ? [f] : [] };
}

/** The flag for a run that did not run real Postgres tests, or null when it did (or the summary cannot be read, which stays as today). */
export function postgresNotRunFlag(repo: string, outcome: PostgresOutcome): Flag | null {
  if (outcome.state === 'all-skipped') {
    return { kind: 'postgres-not-run', repo, detail: `All ${outcome.skipped} real-Postgres test(s) were skipped, so no test ran against a database. Check that the tests read the connection settings the plane gives them.` };
  }
  if (outcome.state === 'none-collected') return { kind: 'postgres-not-run', repo, detail: 'The real-Postgres command collected no tests, so no test ran against a database.' };
  return null;
}
