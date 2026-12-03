import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildFixtures, variantPatch } from '../fixtures/build-fixtures.js';
import { detectRepo, RUST_TEST_FILES } from '../src/onboard.js';
import { cargoIntegrationPath, detectRunner, reportedAsRun } from '../src/verify/overlay.js';
import { scanFakeGreen } from '../src/verify/fake-green.js';
import { fileOutcome, readsPerFile } from '../src/verify/test-run.js';

const FIXTURES = resolve(__dirname, '../fixtures');

// Real `cargo test --test discount` output (cargo 1.100), trimmed.
const PASSED = `   Compiling rustlib v1.0.0 (/work)
    Finished \`test\` profile [unoptimized + debuginfo] target(s) in 0.76s
     Running tests/discount.rs (target/debug/build/rustlib/dcaa8e1065b313de/out/discount-dcaa8e1065b313de)

running 3 tests
test no_discount_keeps_the_price ... ok
test nothing_costs_nothing ... ok
test one_cent_stays_one_cent ... ok

test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
`;
const FAILED = `     Running tests/discount.rs (target/debug/deps/discount-abc)

running 4 tests
test broken ... FAILED

failures:

---- broken stdout ----

thread 'broken' panicked at tests/discount.rs:19:15:
assertion \`left == right\` failed
  left: 12989
 right: 11699

failures:
    broken

test result: FAILED. 3 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

error: test failed, to rerun pass \`--test discount\`
`;
const COMPILE_ERROR = `   Compiling rustlib v1.0.0 (/work)
error[E0425]: cannot find function \`nope\` in this scope
  --> tests/discount.rs:22:20

error: could not compile \`rustlib\` (test "discount") due to 1 previous error
`;
const IGNORED = `     Running tests/discount.rs (target/debug/deps/discount-abc)

running 2 tests
test a ... ok
test b ... ignored

test result: ok. 1 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.00s
`;
// A whole-suite run: unit tests, two integration files and doc tests, each with its own result line.
const WHOLE_SUITE = `     Running unittests src/lib.rs (target/debug/deps/rustlib-111)

running 1 test
test tests::inline ... ok

test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

     Running tests/discount.rs (target/debug/deps/discount-222)

running 1 test
test a ... FAILED

test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

     Running tests/other.rs (target/debug/deps/other-333)

running 1 test
test b ... ok

test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

   Doc-tests rustlib

running 0 tests

test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
`;

describe('what cargo says about one integration test file', () => {
  it('reads passed, failed, a compile error, ignored tests and a missing file', () => {
    expect(fileOutcome(PASSED, 'tests/discount.rs', 'cargotest')).toBe('passed');
    expect(fileOutcome(FAILED, 'tests/discount.rs', 'cargotest')).toBe('failed');
    expect(fileOutcome(COMPILE_ERROR, 'tests/discount.rs', 'cargotest')).toBe('errored');
    expect(fileOutcome(IGNORED, 'tests/discount.rs', 'cargotest')).toBe('not-run');
    expect(fileOutcome('error: no test target named `discount`', 'tests/discount.rs', 'cargotest')).toBe('not-run');
  });

  it('keeps the blocks of a whole-suite run apart, so one file passing cannot cover for another failing', () => {
    expect(fileOutcome(WHOLE_SUITE, 'tests/discount.rs', 'cargotest')).toBe('failed');
    expect(fileOutcome(WHOLE_SUITE, 'tests/other.rs', 'cargotest')).toBe('passed');
    expect(fileOutcome(WHOLE_SUITE, 'tests/missing.rs', 'cargotest')).toBe('not-run');
  });

  it('reads the same answer when stdout and stderr are joined one after the other (headers are on stderr, results on stdout)', () => {
    // What the overlay really got from a container: stdout first, then stderr. Found by running the hidden-test scenario for real.
    const stdout = `
running 1 test
test hidden_rounds_down ... ok

test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
`;
    const stderr = `   Compiling rustlib v1.0.0 (/work)
    Finished \`test\` profile [unoptimized + debuginfo] target(s) in 0.19s
     Running tests/hidden.rs (target/debug/build/rustlib/f33/out/hidden-f33)
`;
    expect(fileOutcome(`${stdout}\n${stderr}`, 'tests/hidden.rs', 'cargotest')).toBe('passed');
    expect(reportedAsRun(`${stdout}\n${stderr}`, 'tests/hidden.rs', 'cargotest')).toBe(true);
    // Cargo stops at the first target that fails, so a file after it has no header at all.
    const out2 = `test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n` + `     Running tests/a.rs (x)\n`;
    expect(fileOutcome(out2, 'tests/a.rs', 'cargotest')).toBe('failed');
    expect(fileOutcome(out2, 'tests/b.rs', 'cargotest')).toBe('not-run');
    // Two targets: the second header pairs with the second result, even though the streams are apart.
    const out3 = `test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\ntest result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n` + `     Running tests/a.rs (x)\n     Running tests/b.rs (y)\n`;
    expect(fileOutcome(out3, 'tests/a.rs', 'cargotest')).toBe('passed');
    expect(fileOutcome(out3, 'tests/b.rs', 'cargotest')).toBe('passed');
    // A header with no result line (the binary died) is never a pass.
    expect(fileOutcome('     Running tests/a.rs (x)\n', 'tests/a.rs', 'cargotest')).toBe('failed');
  });

  it('cannot tell which source file an inline unit test belongs to, so it says unknown and never passed', () => {
    expect(fileOutcome(WHOLE_SUITE, 'src/lib.rs', 'cargotest')).toBe('unknown');
    expect(fileOutcome(PASSED, 'src/discount.rs', 'cargotest')).toBe('unknown');
    expect(cargoIntegrationPath('src/lib.rs')).toBeNull();
    expect(cargoIntegrationPath('tests/common/helpers.rs')).toBeNull();
    expect(cargoIntegrationPath('tests/api/main.rs')).toBe('tests/api/main.rs');
    expect(readsPerFile('cargotest')).toBe(true);
  });

  it('only counts a hidden test as run when its own result block shows tests passing', () => {
    expect(reportedAsRun(PASSED, 'tests/discount.rs', 'cargotest')).toBe(true);
    expect(reportedAsRun(FAILED, 'tests/discount.rs', 'cargotest')).toBe(false);
    expect(reportedAsRun(IGNORED, 'tests/discount.rs', 'cargotest')).toBe(false);
    expect(reportedAsRun(PASSED, 'tests/hidden.rs', 'cargotest')).toBe(false);
    expect(reportedAsRun(WHOLE_SUITE, 'tests/other.rs', 'cargotest')).toBe(true);
    expect(reportedAsRun('running 0 tests\ntest result: ok. 0 passed; 0 failed; 0 ignored', 'tests/discount.rs', 'cargotest')).toBe(false);
  });

  it('recognises cargo test as a per-file runner only when the file command targets test files', () => {
    expect(detectRunner({ commands: { l1: 'cargo test', testFiles: RUST_TEST_FILES } }, '/nonexistent')).toBe('cargotest');
    expect(detectRunner({ commands: { l1: 'cargo test', testFiles: 'cargo test --test' } }, '/nonexistent')).toBe('cargotest');
    // A plain `cargo test` would read file paths as name filters and run nothing: that older config keeps the whole-suite behaviour.
    expect(detectRunner({ commands: { l1: 'cargo test', testFiles: 'cargo test' } }, '/nonexistent')).toBeNull();
    expect(detectRunner({ commands: { l1: 'cargo test', testFiles: 'cargo test --tests' } }, '/nonexistent')).toBeNull();
  });
});

describe('the file-targeted Rust test command', () => {
  // A stand-in `cargo` that prints the arguments it was given, so the shell mapping can be checked without a toolchain.
  const run = (...files: string[]): string => {
    const bin = mkdtempSync(join(tmpdir(), 'fake-cargo-'));
    writeFileSync(join(bin, 'cargo'), '#!/bin/sh\necho "cargo $*"\n');
    chmodSync(join(bin, 'cargo'), 0o755);
    const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
    return execFileSync('sh', ['-c', `${RUST_TEST_FILES} ${files.map(shq).join(' ')}`], { env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8' }).trim();
  };

  it('maps each integration test file to --test name', () => {
    expect(run('tests/discount.rs')).toBe('cargo test --test discount');
    expect(run('tests/discount.rs', 'tests/other.rs')).toBe('cargo test --test discount --test other');
    expect(run('tests/api/main.rs')).toBe('cargo test --test api');
  });

  it('runs the whole suite when no file is an integration test target', () => {
    expect(run('src/lib.rs')).toBe('cargo test');
    expect(run()).toBe('cargo test');
  });

  it('does not turn a helper module inside tests/ into a test target', () => {
    // `tests/common/helpers.rs` and `tests/common/mod.rs` are modules of a target; `--test helpers` would make cargo fail.
    expect(run('tests/common/helpers.rs')).toBe('cargo test');
    expect(run('tests/common/mod.rs')).toBe('cargo test');
    expect(run('tests/a/b/main.rs')).toBe('cargo test');
    expect(run('tests/common/mod.rs', 'tests/discount.rs')).toBe('cargo test --test discount');
  });
});

describe('the Rust fixture crate', () => {
  it('is detected the way `factory onboard` would propose it, with commands that fit it', () => {
    const d = detectRepo(join(FIXTURES, 'rustlib'));
    expect(d).toMatchObject({ ecosystem: 'rust', toolchain: 'rust', hasTests: true });
    expect(d.commands).toMatchObject({ install: 'cargo fetch', l0: 'cargo check --all-targets', l1: 'cargo test', testFiles: RUST_TEST_FILES });
    expect(d.testGlobs).toEqual(['tests/**/*.rs']);
    expect(d.notes.join(' ')).toContain('cargo clippy');
  });

  it('says plainly that a crate with no tests/ folder has nothing for level 1 to prove', () => {
    const dir = mkdtempSync(join(tmpdir(), 'no-tests-'));
    writeFileSync(join(dir, 'Cargo.toml'), '[package]\nname = "x"\nversion = "0.1.0"\nedition = "2021"\n');
    const d = detectRepo(dir);
    expect(d.hasTests).toBe(false);
    expect(d.notes.join(' ')).toContain('tests/*.rs');
  });

  it('builds with a buggy main, a fix, a no-op and a weakened-test branch, each touching only its own repo', () => {
    const out = mkdtempSync(join(tmpdir(), 'rust-fx-'));
    buildFixtures(out);
    const fix = variantPatch(out, 'rustlib', 'rust-human-fix')!;
    expect(fix).toContain('cents * (100 - percent) / 100');
    expect(fix).toContain('tests/discount.rs');
    expect(variantPatch(out, 'golib', 'rust-human-fix')).toBeNull();
    expect(variantPatch(out, 'rustlib', 'go-human-fix')).toBeNull();
    expect(variantPatch(out, 'rustlib', 'rust-noop')).not.toContain('100 - percent');
    expect(variantPatch(out, 'rustlib', 'rust-weakened-test')).toContain('-    assert_eq!(apply(12999, 0), 12999);');
  });
});

describe('the fake-green scan reads Rust and Go test forms', () => {
  const sh = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8' }).trim();
  const scan = async (base: Record<string, string>, head: Record<string, string>, globs: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'fg-'));
    sh(dir, 'init', '-q');
    for (const [f, c] of Object.entries(base)) {
      execFileSync('mkdir', ['-p', join(dir, f, '..')]);
      writeFileSync(join(dir, f), c);
    }
    sh(dir, 'add', '-A');
    sh(dir, 'commit', '-q', '-m', 'base');
    const b = sh(dir, 'rev-parse', 'HEAD');
    for (const [f, c] of Object.entries(head)) writeFileSync(join(dir, f), c);
    sh(dir, 'add', '-A');
    sh(dir, 'commit', '-q', '-m', 'head');
    return scanFakeGreen(dir, 'r', b, sh(dir, 'rev-parse', 'HEAD'), globs);
  };
  const rs = (...asserts: string[]) => `#[test]\nfn t() {\n${asserts.map((a) => `    ${a}\n`).join('')}}\n`;

  it('flags removed Rust assertions', async () => {
    const flags = await scan({ 'tests/a.rs': rs('assert_eq!(f(1), 1);', 'assert!(f(2) > 0);', 'assert_ne!(f(3), 0);') }, { 'tests/a.rs': rs('assert_eq!(f(1), 1);') }, ['tests/**/*.rs']);
    expect(flags.map((f) => f.kind)).toContain('assertions-removed');
  });

  it('flags a Rust assertion swapped for one that cannot fail, and an added #[ignore]', async () => {
    const weak = await scan({ 'tests/a.rs': rs('assert_eq!(f(1), 1);') }, { 'tests/a.rs': rs('assert!(true);') }, ['tests/**/*.rs']);
    expect(weak.map((f) => f.kind)).toContain('assertions-weakened');
    const skipped = await scan({ 'tests/a.rs': rs('assert_eq!(f(1), 1);') }, { 'tests/a.rs': `#[ignore]\n${rs('assert_eq!(f(1), 1);')}` }, ['tests/**/*.rs']);
    expect(skipped.map((f) => f.kind)).toContain('test-skipped');
  });

  it('flags a skipped Go test and removed Go checks, and leaves an added test alone', async () => {
    const goTest = (...body: string[]) => `package p\n\nimport "testing"\n\nfunc TestX(t *testing.T) {\n${body.map((b) => `\t${b}\n`).join('')}}\n`;
    const skip = await scan({ 'p/a_test.go': goTest('t.Fatalf("x")') }, { 'p/a_test.go': goTest('t.Skip("later")') }, ['**/*_test.go']);
    expect(skip.map((f) => f.kind)).toEqual(expect.arrayContaining(['test-skipped']));
    const removed = await scan({ 'p/a_test.go': goTest('t.Fatalf("a")', 't.Errorf("b")') }, { 'p/a_test.go': goTest('') }, ['**/*_test.go']);
    expect(removed.map((f) => f.kind)).toContain('assertions-removed');
    const added = await scan({ 'p/a_test.go': goTest('t.Fatalf("a")') }, { 'p/a_test.go': goTest('t.Fatalf("a")', 't.Fatalf("b")') }, ['**/*_test.go']);
    expect(added).toEqual([]);
  });
});
