import { describe, expect, it } from 'vitest';
import { failingHumanTests, humanTestCounts, ticketHint } from '../src/backtest/human-tests.js';
import { renderReport, type CaseReport } from '../src/backtest/harness.js';

const PYTEST = `
=========================== short test summary info ============================
FAILED tests/test_ingest.py::test_cursor_path_uses_metadata_column_on_postgres - AssertionError: assert 'metadata_json' not in sql
FAILED tests/test_ingest.py::test_main_counts_setup_failure - SystemExit: 1
ERROR request 42 failed with a timeout
=================== 2 failed, 19 passed in 3.21s ===================
`;
const VITEST = `
 FAIL  src/a.test.ts > cart > adds the total of two lines
 ✓ src/b.test.ts (3 tests) 4ms
 Test Files  1 failed | 1 passed (2)
      Tests  1 failed | 5 passed (6)
`;
const GO = `
=== RUN   TestTotals
--- PASS: TestTotals (0.00s)
=== RUN   TestDiscountRounds
--- FAIL: TestDiscountRounds (0.00s)
--- FAIL: TestDiscountRounds/half_cent (0.00s)
FAIL
`;
const CARGO = `
running 3 tests
test totals ... ok
test discount_rounds ... FAILED
test tax ... ok
test result: FAILED. 2 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out
`;

describe('which human tests fail on the candidate', () => {
  it('reads pytest failures by id and ignores application log lines', () => {
    expect(failingHumanTests(PYTEST)).toEqual([
      'tests/test_ingest.py::test_cursor_path_uses_metadata_column_on_postgres',
      'tests/test_ingest.py::test_main_counts_setup_failure',
    ]);
    expect(humanTestCounts(PYTEST)).toEqual({ passed: 19, failed: 2 });
  });

  it('reads vitest and jest failures with their suite path', () => {
    expect(failingHumanTests(VITEST)).toEqual(['src/a.test.ts > cart > adds the total of two lines']);
    expect(humanTestCounts(VITEST)).toEqual({ passed: 5, failed: 1 });
  });

  it('reads go test failures (the parent test, not its subtests) and counts', () => {
    expect(failingHumanTests(GO)).toEqual(['TestDiscountRounds']);
    expect(humanTestCounts(GO)).toEqual({ passed: 1, failed: 1 });
  });

  it('reads cargo test failures and counts', () => {
    expect(failingHumanTests(CARGO)).toEqual(['discount_rounds']);
    expect(humanTestCounts(CARGO)).toEqual({ passed: 2, failed: 1 });
  });

  it('gives nothing and null counts for output it cannot read, never a guess', () => {
    expect(failingHumanTests('Segmentation fault')).toEqual([]);
    expect(humanTestCounts('Segmentation fault')).toEqual({ passed: null, failed: null });
  });
});

describe('whether the ticket names what a failing test checks', () => {
  const ticket = 'Writing an ingested record fails on production with a missing column error. The metadata column must be used for the record.';

  it('says named when the test name shares its significant words with the ticket', () => {
    expect(ticketHint('tests/t.py::test_record_uses_metadata_column', ticket)).toBe('named in the ticket');
  });

  it('says not named when it does not, and uses only the test name, never the file path', () => {
    expect(ticketHint('tests/test_ingest.py::test_terms_compliant_lookup_filters_by_current_schema', ticket)).toBe('not named in the ticket');
    expect(ticketHint('tests/metadata_column.py::test_zebra_giraffe', ticket)).toBe('not named in the ticket');
  });

  it('splits suite names and camel case and ignores filler words', () => {
    expect(ticketHint('src/a.test.ts > cart > should use the metadataColumn', ticket)).toBe('named in the ticket');
  });
});

describe('the backtest report row for human tests', () => {
  const base: CaseReport = {
    id: 'BT-03',
    outcome: 'prs-open',
    gate: 'pass',
    reached: 'L4',
    repro: 'R1',
    rounds: 1,
    seconds: 60,
    agentRuns: 3,
    spendUsd: 0.7,
    cacheReadShare: 0.9,
    fileOverlap: 1,
    humanTestsPass: false,
    suspectedFalseGreen: true,
    humanTests: { passed: 4, failed: 1, failing: [{ id: 'tests/t.py::test_cursor_path', hint: 'not named in the ticket' }] },
  };

  it('does not call it a false green, asks a person to read each failure and lists them with the hint', () => {
    const md = renderReport([base]);
    expect(md).toContain('Human tests that fail on a passing candidate (read each');
    expect(md).toContain('| each read and explained | 1 case(s) to read |');
    // The row title may ask whether it is a false green. The list and the notes about a case never say that it is one.
    expect(md.slice(md.indexOf('## Human tests that fail on a passing candidate'))).not.toMatch(/false green/i);
    expect(md).toContain('## Human tests that fail on a passing candidate');
    expect(md).toContain('- BT-03: 4 passed, 1 failed');
    expect(md).toContain('  - `tests/t.py::test_cursor_path` (not named in the ticket)');
    expect(md).toContain('- BT-03: a person must read these failures');
  });

  it('has no such section when nothing fails', () => {
    const md = renderReport([{ ...base, humanTestsPass: true, suspectedFalseGreen: false, humanTests: { passed: 5, failed: 0, failing: [] } }]);
    expect(md).toContain('| each read and explained | 0 case(s) to read |');
    expect(md).not.toContain('## Human tests that fail on a passing candidate');
  });
});
