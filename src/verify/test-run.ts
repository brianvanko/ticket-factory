import { cargoBlock, cargoIntegrationPath, type detectRunner } from './overlay.js';
import { jestFileState, printedPath } from './test-match.js';

/**
 * What the runner's own output says about one test file, read per file (never from the exit code of the whole run):
 * - passed: the runner ran the file, at least one test, and none failed or were skipped.
 * - failed: the runner ran the file and a test in it failed.
 * - errored: the runner picked the file up and it could not run (an import of a missing module, a syntax error, a collection error).
 * - not-run: the runner did not run it ("No test files found", "no tests ran", the file is not in the output at all).
 * - unknown: this runner's output is not one the factory reads per file.
 * Only `errored` and `failed` count as "failed" when asking whether a new test fails on the base commit. `not-run` never does.
 */
export type FileOutcome = 'passed' | 'failed' | 'errored' | 'not-run' | 'unknown';

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g');
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

type Runner = ReturnType<typeof detectRunner>;

/** The flags to add to a repo's own test command so its output names each file and each result (pytest's quiet mode prints neither). */
export const verbosityFor = (runner: Runner): string => (runner === 'pytest' ? ' -v -v' : '');

/** True for the runners whose per-file lines this module reads. */
export const readsPerFile = (runner: Runner): boolean => runner === 'vitest' || runner === 'jest' || runner === 'pytest' || runner === 'cargotest';

/**
 * Cargo prints a "Running tests/name.rs" block with its own "test result" line for each integration test file, so those files are
 * read per file. A source file with inline `#[cfg(test)]` tests is not: cargo reports those once per crate, under test names
 * (`module::tests::name`) that do not name the file, so the answer for such a file is `unknown` (not determinable), never `passed`.
 * A compile error in a test target prints `could not compile ... (test "name")`, which is `errored`.
 */
function cargoOutcome(out: string, file: string): FileOutcome {
  const rel = cargoIntegrationPath(file);
  if (rel === null) return 'unknown';
  const target = rel.replace(/^tests\//, '').replace(/(\/main)?\.rs$/, '');
  if (new RegExp(`could not compile \`[^\`]+\` \\(test "${escapeRe(target)}"\\)`).test(out)) return 'errored';
  const block = cargoBlock(out, file);
  if (block === null) return 'not-run';
  if (!block.ok || block.failed > 0) return 'failed';
  if (block.passed === 0 || block.ignored > 0) return 'not-run';
  return 'passed';
}

export function fileOutcome(rawOutput: string, file: string, runner: Runner): FileOutcome {
  if (!readsPerFile(runner)) return 'unknown';
  const out = rawOutput.replace(ANSI, '');
  if (runner === 'cargotest') return cargoOutcome(out, file);
  // The path the runner printed for this file, matched on a path boundary (see test-match.ts). A name that only ends the same way, or
  // the same name in another folder, is another file and is not read as this one.
  const printed = printedPath(out, file);
  if (printed === null) return 'not-run';
  const name = escapeRe(printed);
  if (runner === 'vitest') {
    // "✓ src/a.test.ts (3 tests) 4ms", "❯ src/a.test.ts (3 tests | 1 failed)", "↓ src/a.test.ts (3 tests | 3 skipped)"
    const summary = new RegExp(`^\\s*([✓❯×✗↓])\\s+${name}\\s+\\((\\d+) tests?([^)]*)\\)`, 'm').exec(out);
    if (summary) {
      const n = Number(summary[2]);
      const rest = summary[3] ?? '';
      if (n === 0) return 'errored';
      if (/skipped/.test(rest)) return 'not-run';
      return summary[1] === '✓' && !/failed/.test(rest) ? 'passed' : 'failed';
    }
    // A file that cannot load has no per-test summary: "FAIL  src/a.test.ts [ src/a.test.ts ]" with the error under it.
    if (new RegExp(`^\\s*(FAIL|❯|×)\\s+${name}`, 'm').test(out)) return 'errored';
    return 'not-run';
  }
  if (runner === 'jest') {
    const j = jestFileState(out, printed);
    if (!j.listed) return 'not-run';
    if (!j.pass) return /Test suite failed to run/i.test(out) ? 'errored' : 'failed';
    // Verbose output lists the file's tests, so a skip is placed in its file. Without it, jest prints one summary for the whole run:
    // when that summary has no passed test at all, no file in the run ran one; when it mixes passes and skips, the file cannot be told.
    if (j.verbose) return j.skipped ? 'not-run' : 'passed';
    if ((j.runSkipped ?? 0) > 0) return (j.runPassed ?? 0) === 0 ? 'not-run' : 'unknown';
    return 'passed';
  }
  // pytest, verbose: "tests/test_a.py::test_x PASSED". A collection error prints "ERROR collecting tests/test_a.py" or "ERROR tests/test_a.py".
  const results = [...out.matchAll(new RegExp(`^${name}::\\S.*?\\s(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)\\b`, 'gm'))].map((x) => x[1]);
  if (new RegExp(`^(ERROR collecting|ERROR)\\s+${name}\\s*(?:$|-|_)`, 'm').test(out) || new RegExp(`^_+ ERROR collecting ${name} _+`, 'm').test(out)) return results.length === 0 ? 'errored' : 'failed';
  if (results.length === 0) return 'not-run';
  if (results.every((x) => x === 'SKIPPED')) return 'not-run';
  if (results.some((x) => x === 'FAILED' || x === 'ERROR')) return 'failed';
  return results.every((x) => x === 'PASSED') ? 'passed' : 'failed';
}

/** Per-file outcomes for a run, keyed by the path the plane passed to the runner. */
export function fileOutcomes(rawOutput: string, files: string[], runner: Runner): Record<string, FileOutcome> {
  return Object.fromEntries(files.map((f) => [f, fileOutcome(rawOutput, f, runner)]));
}

/** What the plane concluded about one changed test file, for the requirements table and the PR. */
export interface NewTestRun {
  repo: string;
  path: string;
  /** Did the repo's own runner run the file on the candidate? null when this runner's output is not read per file. */
  collected: boolean | null;
  /** The file on the candidate: passed, or not. */
  passesOnCandidate: boolean | null;
  /**
   * On the base commit: `fails` (ran or errored, so it needs the change), `passes` (it tests nothing new), `could-not-run` (the runner
   * did not run it there, or the container failed), `not-checked` (not asked: a bug ticket, which has its own R1 check).
   */
  base: 'fails' | 'passes' | 'could-not-run' | 'not-checked';
}

/**
 * Whether the runner ran a test file, read from its per-file outcome. `null` says nothing was learned: the candidate never ran, or the
 * runner's output cannot be read per file (`unknown`). Only a runner whose output IS read and does not mention the file, or reports it
 * as not run, gives `false`, which is what the `test-not-collected` flag is raised for. "Could not tell" is never "not collected".
 */
export function collectedFrom(outcome: FileOutcome | undefined, candidateRan: boolean): boolean | null {
  if (!candidateRan || outcome === 'unknown') return null;
  return outcome !== undefined && outcome !== 'not-run';
}

/** The base verdict for one file from its outcome on the base. A run that did not happen (install failure, timeout) is `could-not-run`. */
export function baseVerdict(outcome: FileOutcome | undefined, ranOk: boolean): NewTestRun['base'] {
  if (!ranOk || outcome === undefined) return 'could-not-run';
  if (outcome === 'failed' || outcome === 'errored') return 'fails';
  if (outcome === 'passed') return 'passes';
  return 'could-not-run';
}
