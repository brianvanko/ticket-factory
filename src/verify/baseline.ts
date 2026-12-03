import { existsSync, readFileSync } from 'node:fs';

/**
 * Failing test ids from a test runner's log: lines such as `FAILED tests/test_a.py::test_b - AssertionError`
 * (pytest) or `FAIL src/a.test.ts > suite > name` (vitest, jest). Only the id is kept. A log with no such lines
 * gives an empty set, and the caller then falls back to comparing exit codes.
 */
export function failingTests(log: string): Set<string> {
  const ids = new Set<string>();
  for (const line of log.split('\n')) {
    const m = line.match(/^\s*(?:FAILED|FAIL|ERROR)\s+(\S.*?)(?:\s+-\s+.*)?$/);
    // A test id, not an application log line that happens to start with ERROR: a pytest node id (file::test), a
    // vitest or jest path with ` > ` between names, or a test file path. Log lines carry request ids and times.
    if (m && /^[\w./\\-]+(::|\s>\s|$)/.test(m[1]!) && /(::|\s>\s|\.(test|spec)\.|(^|[/\\])test_[\w.-]*$|_test\.\w+$)/.test(m[1]!)) ids.add(m[1]!.trim());
  }
  return ids;
}

export function failingTestsIn(file: string | undefined): Set<string> {
  return file && existsSync(file) ? failingTests(readFileSync(file, 'utf8')) : new Set();
}

export interface BaselineVerdict {
  /** Every failing test also fails on base, or (when ids are unavailable) both runs failed. */
  inherited: boolean;
  /** Tests that fail on the candidate and not on the base. */
  added: string[];
  /** True when the comparison used test ids, not just exit codes. */
  byTest: boolean;
}

/**
 * An id that names a whole test file, not one test. Jest prints one `FAIL path` line per file, so a new failing test in a file that
 * already failed on the base gives the same id on both sides.
 */
const isFileLevel = (id: string): boolean => !/(::|\s>\s)/.test(id) && /(\.(test|spec)\.\w+|(^|[\\/])test_[\w.-]*\.py|_test\.\w+)$/.test(id);

export function compareToBase(cand: Set<string>, base: Set<string>, baseFails: boolean): BaselineVerdict {
  if (!baseFails) return { inherited: false, added: [...cand], byTest: false };
  if (cand.size === 0 || base.size === 0) return { inherited: true, added: [], byTest: false };
  const added = [...cand].filter((t) => !base.has(t));
  if (added.length > 0) return { inherited: false, added, byTest: true };
  // Every failing id is also on the base. With test names that settles it. With file names it does not: the failing test may be a new one
  // in a file that already failed, so the comparison is by exit code only and the verdict says so.
  return { inherited: true, added: [], byTest: ![...cand].some(isFileLevel) };
}
