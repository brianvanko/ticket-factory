import { describe, expect, it } from 'vitest';
import { compareToBase, failingTests } from '../src/verify/baseline.js';

/**
 * The baseline comparison asks "does this failure also happen on the base commit?" by comparing the NAMES of failing tests, and falls
 * back to comparing exit codes when a log has no names. `failingTests` reads pytest, vitest and jest lines. It reads nothing from
 * `go test` or `cargo test` output, so for those two the comparison is by exit code only. That is a known gap, written down here:
 * the `it.fails` tests state what the behaviour SHOULD be and pass today because it is not. When someone teaches `failingTests` the Go
 * and cargo formats, those two tests start failing, which is the cue to delete the `.fails` marker and tighten the scenarios.
 */

// Real `go test -v` output for a failing test in one package of a module with two packages.
const GO_FAILING = `=== RUN   TestNoDiscountKeepsThePrice
--- PASS: TestNoDiscountKeepsThePrice (0.00s)
=== RUN   TestTenPercentOffIsTakenFromThePriceInCents
    discount_test.go:12: Apply(12999, 10) = 12989, want 11699
--- FAIL: TestTenPercentOffIsTakenFromThePriceInCents (0.00s)
FAIL
FAIL	example.invalid/golib/discount	0.003s
ok  	example.invalid/golib/tax	0.002s
FAIL
`;

// Real `cargo test` output for a failing integration test.
const CARGO_FAILING = `     Running tests/discount.rs (target/debug/deps/discount-abc)

running 4 tests
test no_discount_keeps_the_price ... ok
test broken ... FAILED

failures:

---- broken stdout ----
thread 'broken' panicked at tests/discount.rs:19:15:

failures:
    broken

test result: FAILED. 3 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
`;

describe('failing test names from go and cargo output (known gap)', () => {
  it('reads no names from go test output today', () => {
    expect(failingTests(GO_FAILING).size).toBe(0);
  });

  it('reads no names from cargo test output today', () => {
    expect(failingTests(CARGO_FAILING).size).toBe(0);
  });

  // The behaviour we want: the failing Go test and the failing cargo test are named.
  it.fails('should name the failing Go test', () => {
    expect([...failingTests(GO_FAILING)].join(' ')).toContain('TestTenPercentOffIsTakenFromThePriceInCents');
  });

  it.fails('should name the failing cargo test', () => {
    expect([...failingTests(CARGO_FAILING)].join(' ')).toContain('broken');
  });

  it('falls back to exit codes when there are no names, and says so (byTest false)', () => {
    // Base red in one package, candidate red: with no names the two runs cannot be told apart, so the failure is called inherited.
    const v = compareToBase(failingTests(GO_FAILING), failingTests(GO_FAILING), true);
    expect(v).toEqual({ inherited: true, added: [], byTest: false });
  });

  it('does not call a failure inherited when the base run passed, with or without names', () => {
    expect(compareToBase(failingTests(GO_FAILING), new Set(), false).inherited).toBe(false);
  });
});
