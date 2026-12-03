import { describe, expect, it } from 'vitest';
import { reportedAsRun } from '../src/verify/overlay.js';
import { fileOutcome } from '../src/verify/test-run.js';
import { printedPath } from '../src/verify/test-match.js';

describe('which printed line belongs to which test file', () => {
  it('does not take another file whose name only ends the same way', () => {
    // hidden tests/util.test.ts, but only src/myutil.test.ts ran
    expect(reportedAsRun(' ✓ src/myutil.test.ts (3 tests) 4ms', 'tests/util.test.ts', 'vitest')).toBe(false);
    expect(reportedAsRun(' ✓ src/util.test.ts (3 tests) 4ms', 'tests/util.test.ts', 'vitest')).toBe(false);
    expect(reportedAsRun(' ✓ tests/util.test.ts (3 tests) 4ms', 'tests/util.test.ts', 'vitest')).toBe(true);
  });

  it('does not read a result for src/b/index.test.ts as the result for src/a/index.test.ts', () => {
    const out = ' ✓ src/b/index.test.ts (2 tests) 3ms';
    expect(fileOutcome(out, 'src/a/index.test.ts', 'vitest')).toBe('not-run');
    expect(fileOutcome('PASS src/b/index.test.ts', 'src/a/index.test.ts', 'jest')).toBe('not-run');
    expect(fileOutcome('src/b/test_x.py::test_one PASSED', 'src/a/test_x.py', 'pytest')).toBe('not-run');
    expect(fileOutcome(out, 'src/b/index.test.ts', 'vitest')).toBe('passed');
  });

  it('still finds the file when the runner prints a longer path or a shorter unique one', () => {
    expect(fileOutcome(' ✓ ./src/a.test.ts (1 test) 1ms', 'src/a.test.ts', 'vitest')).toBe('passed');
    expect(fileOutcome('PASS /work/repo/src/a.test.ts', 'src/a.test.ts', 'jest')).toBe('passed');
    expect(fileOutcome(' ✓ a.test.ts (1 test) 1ms', 'src/a.test.ts', 'vitest')).toBe('passed');
    expect(fileOutcome('PASS a/index.test.ts', 'src/a/index.test.ts', 'jest')).toBe('passed');
    expect(fileOutcome('tests/test_a.py::test_x PASSED', 'repo/tests/test_a.py', 'pytest')).toBe('passed');
  });

  it('gives up, and says not-run, when a shorter printed path could be either of two files', () => {
    const out = ' ✓ index.test.ts (1 test) 1ms\n ✓ b/index.test.ts (1 test) 1ms';
    expect(printedPath(out, 'src/a/index.test.ts')).toBeNull();
    expect(printedPath(out, 'src/b/index.test.ts')).toBe('b/index.test.ts');
  });

  it('normalises backslashes and ignores the ::test part', () => {
    expect(printedPath('tests\\test_a.py::test_x PASSED', 'tests/test_a.py')).toBe('tests\\test_a.py');
  });
});

describe('a jest file whose tests were skipped did not run', () => {
  const summary = 'Test Suites: 1 passed, 1 total\nTests:       2 skipped, 2 total\nSnapshots:   0 total';
  it('is not reported as run when the summary has skipped tests (the doubled backslash never matched)', () => {
    expect(reportedAsRun(`PASS tests/h.test.ts\n${summary}`, 'tests/h.test.ts', 'jest')).toBe(false);
    expect(reportedAsRun('PASS tests/h.test.ts\nTests:       3 passed, 3 total', 'tests/h.test.ts', 'jest')).toBe(true);
  });
  it('is read per file from verbose output when the output has it', () => {
    const out = ['PASS tests/a.test.ts', '  suite', '    ✓ does x (3 ms)', 'PASS tests/b.test.ts', '  suite', '    ○ skipped does y', '    ○ skipped does z', 'Tests: 2 skipped, 1 passed, 3 total'].join('\n');
    expect(fileOutcome(out, 'tests/a.test.ts', 'jest')).toBe('passed');
    expect(fileOutcome(out, 'tests/b.test.ts', 'jest')).toBe('not-run');
    expect(reportedAsRun(out, 'tests/a.test.ts', 'jest')).toBe(true);
    expect(reportedAsRun(out, 'tests/b.test.ts', 'jest')).toBe(false);
  });
  it('is not-run, never passed, when only the summary says everything was skipped', () => {
    expect(fileOutcome(`PASS tests/h.test.ts\n${summary}`, 'tests/h.test.ts', 'jest')).toBe('not-run');
  });
  it('is unknown, never passed, when the run mixed skips and passes and the output does not say which file skipped', () => {
    const out = 'PASS tests/a.test.ts\nPASS tests/b.test.ts\nTests:       1 skipped, 4 passed, 5 total';
    expect(fileOutcome(out, 'tests/a.test.ts', 'jest')).toBe('unknown');
    expect(reportedAsRun(out, 'tests/a.test.ts', 'jest')).toBe(false);
  });
  it('stays passed for a plain passing file with no skips', () => {
    expect(fileOutcome('PASS tests/h.test.ts\nTests:       3 passed, 3 total', 'tests/h.test.ts', 'jest')).toBe('passed');
  });
});
