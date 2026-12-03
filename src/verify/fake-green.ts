import { changedFiles, git } from '../util/git.js';
import { matchesAny } from '../util/glob.js';
import type { Flag } from './evidence.js';

/**
 * A line that holds an assertion: JS/TS `expect(` and `assert(`, a Python `assert` statement (no parentheses: `assert x == y`),
 * and unittest-style `self.assertEqual(`. Without the statement form every plain Python assertion was invisible to the count.
 */
const ASSERTION = /\bexpect\s*\(|\bassert(\.\w+)?\s*\(|^[+-]\s*assert\s+\S|\.assert[A-Z]\w*\s*\(|\b(?:debug_)?assert(?:_eq|_ne)?!\s*[([{]|\brequire\.\w+\s*\(|\bt\.(?:Fatal|Error|FailNow)f?\s*\(/;
// Rust adds `assert!`, `assert_eq!`, `assert_ne!` and their `debug_` forms; Go adds testify's `require.X(` and a test's own `t.Fatal`/`t.Errorf` calls.
const SKIP = /\b(describe|it|test)\.(skip|todo|only)\b|\bx(it|describe|test)\s*\(|#\[ignore\b|\bt\.Skip(?:f|Now)?\s*\(/;
/**
 * An assertion that cannot fail or says almost nothing: a literal subject (`expect(1)`, `expect(true)`), a value compared with
 * itself, `assert True`, or a matcher that only checks something exists. Swapping a real assertion for one of these keeps the
 * assertion count the same, so the count alone cannot see it.
 */
const TRIVIAL = [
  /\bexpect\s*\(\s*(true|false|null|undefined|-?\d+(\.\d+)?|'[^']*'|"[^"]*"|`[^`]*`)\s*\)/,
  /\bexpect\s*\(\s*([^()]+?)\s*\)\s*\.\s*(toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)/,
  /\bassert\s+(True|1|not\s+False)\s*(,.*)?$/,
  /\bassert\s+[\w.]+\s+is\s+not\s+None\s*(,.*)?$/,
  /\.assertTrue\s*\(\s*True\s*\)|\.assertIsNotNone\s*\(/,
  /\bassert\s+([\w.]+)\s*==\s*\1\s*$/,
  /\bassert!\s*\(\s*true\s*\)/,
  /\bassert_eq!\s*\(\s*([\w.:]+)\s*,\s*\1\s*\)/,
  /\.(toBeTruthy|toBeDefined)\s*\(\s*\)/,
  /\.not\s*\.\s*(toBeNull|toBeUndefined)\s*\(\s*\)/,
  /expect\.anything\s*\(\s*\)/,
];
const isTrivial = (line: string): boolean => TRIVIAL.some((re) => re.test(line.replace(/^\+/, '').trim()));
const TEST_CONFIG = ['jest.config.*', 'vitest.config.*', '**/jest.config.*', '**/vitest.config.*', '.mocharc.*'];

/**
 * Looks for ways a change can turn tests green without fixing anything:
 * deleted tests, skipped tests, fewer assertions, or a changed test setup.
 * `checkout` must contain both commits.
 */
export async function scanFakeGreen(checkout: string, repo: string, baseSha: string, headSha: string, testGlobs: string[]): Promise<Flag[]> {
  const flags: Flag[] = [];
  for (const f of await changedFiles(checkout, baseSha, headSha)) {
    const isTest = matchesAny(f.path, testGlobs);
    if (isTest && f.status === 'D') {
      flags.push({ kind: 'test-deleted', repo, file: f.path, detail: 'a test file was deleted' });
      continue;
    }
    if (matchesAny(f.path, TEST_CONFIG)) {
      flags.push({ kind: 'test-config-changed', repo, file: f.path, detail: 'the test runner configuration was changed' });
    }
    if (!isTest && f.path !== 'package.json' && !f.path.endsWith('/package.json')) continue;

    const patch = await git(checkout, ['diff', '-U0', '--no-color', baseSha, headSha, '--', f.path]);
    const body = patch.split('\n').filter((l) => !l.startsWith('+++') && !l.startsWith('---'));
    const added = body.filter((l) => l.startsWith('+'));
    const removed = body.filter((l) => l.startsWith('-'));

    if (!isTest) {
      if ([...added, ...removed].some((l) => /"test(:[\w-]+)?"\s*:/.test(l))) {
        flags.push({ kind: 'test-config-changed', repo, file: f.path, detail: 'a test script in package.json was changed' });
      }
      continue;
    }
    const skipped = added.filter((l) => SKIP.test(l)).length;
    if (skipped > 0) {
      flags.push({ kind: 'test-skipped', repo, file: f.path, detail: `${skipped} added line(s) skip or narrow tests` });
    }
    // Same count, weaker content: a real assertion went away and a trivial one came in.
    const trivialAdded = added.filter((l) => ASSERTION.test(l) && isTrivial(l)).length;
    const trivialRemoved = removed.filter((l) => ASSERTION.test(l) && isTrivial(l)).length;
    if (removed.some((l) => ASSERTION.test(l)) && trivialAdded > trivialRemoved) {
      flags.push({ kind: 'assertions-weakened', repo, file: f.path, detail: `${trivialAdded - trivialRemoved} added assertion(s) cannot fail or only check that a value exists, where an assertion was removed` });
    }
    const assertionsRemoved = removed.filter((l) => ASSERTION.test(l)).length;
    const assertionsAdded = added.filter((l) => ASSERTION.test(l)).length;
    if (assertionsRemoved > assertionsAdded) {
      flags.push({
        kind: 'assertions-removed',
        repo,
        file: f.path,
        detail: `${assertionsRemoved} assertion(s) removed, ${assertionsAdded} added`,
      });
    }
  }
  return flags;
}
