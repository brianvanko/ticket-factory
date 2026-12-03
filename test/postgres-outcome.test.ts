import { describe, expect, it } from 'vitest';
import { postgresNotRunFlag, postgresOutcome } from '../src/verify/postgres-outcome.js';

describe('did the real-Postgres run run any real test', () => {
  it('reads a pytest run that passed tests', () => {
    expect(postgresOutcome('tests/test_pg.py ....s\n\n=== 4 passed, 1 skipped in 2.31s ===')).toEqual({ state: 'ran', passed: 4, skipped: 1 });
    expect(postgresOutcome('=== 7 passed in 0.5s ===').state).toBe('ran');
  });

  it('says all-skipped for a run that exits 0 with every test skipped (the repo skips itself without a database)', () => {
    expect(postgresOutcome('tests/test_pg.py sss\n\n=== 3 skipped in 0.04s ===')).toEqual({ state: 'all-skipped', passed: 0, skipped: 3 });
    expect(postgresOutcome('=== 3 skipped, 2 warnings in 0.04s ===').state).toBe('all-skipped');
  });

  it('says none-collected when nothing was collected', () => {
    expect(postgresOutcome('collected 0 items\n\n=== no tests ran in 0.01s ===').state).toBe('none-collected');
    expect(postgresOutcome('No test files found, exiting with code 1').state).toBe('none-collected');
    expect(postgresOutcome('ok  \texample/db\t0.004s [no tests to run]').state).toBe('none-collected');
  });

  it('reads vitest, jest and go test -v summaries', () => {
    expect(postgresOutcome(' Test Files  1 passed (1)\n      Tests  5 passed | 2 skipped (7)').state).toBe('ran');
    expect(postgresOutcome('Tests:       4 skipped, 4 total').state).toBe('all-skipped');
    expect(postgresOutcome('Tests:       3 skipped, 2 passed, 5 total').state).toBe('ran');
    expect(postgresOutcome('--- SKIP: TestA (0.00s)\n--- SKIP: TestB (0.00s)\nPASS').state).toBe('all-skipped');
    expect(postgresOutcome('--- PASS: TestA (0.01s)\n--- SKIP: TestB (0.00s)\nPASS')).toEqual({ state: 'ran', passed: 1, skipped: 1 });
  });

  it('strips terminal colour and ignores an old summary far above the end', () => {
    const esc = String.fromCharCode(27);
    expect(postgresOutcome(`${esc}[32m=== 4 passed in 1s ===${esc}[0m`).state).toBe('ran');
    const old = ['=== 9 passed in 1s ===', ...Array.from({ length: 80 }, () => 'noise'), '=== 2 skipped in 1s ==='].join('\n');
    expect(postgresOutcome(old).state).toBe('all-skipped');
  });

  it('is unknown, and flags nothing, for output it cannot read', () => {
    const o = postgresOutcome('some runner we do not know');
    expect(o.state).toBe('unknown');
    expect(postgresNotRunFlag('api', o)).toBeNull();
  });

  it('flags a run that did not run real tests, advisory and with the repo named', () => {
    const f = postgresNotRunFlag('api', postgresOutcome('=== 3 skipped in 0.04s ==='))!;
    expect(f.kind).toBe('postgres-not-run');
    expect(f.repo).toBe('api');
    expect(f.detail).toContain('All 3 real-Postgres test(s) were skipped');
    expect(postgresNotRunFlag('api', postgresOutcome('=== 3 passed in 1s ==='))).toBeNull();
    expect(postgresNotRunFlag('api', postgresOutcome('no tests ran'))!.detail).toContain('collected no tests');
  });
});
