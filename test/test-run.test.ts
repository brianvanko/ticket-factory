import { describe, expect, it } from 'vitest';
import { ProofClaimSchema, type ProofClaim, type Requirement } from '../src/plan/requirements.js';
import { decideRequirements, type RequirementFacts } from '../src/verify/requirements.js';
import { baseVerdict, fileOutcome, fileOutcomes, readsPerFile, verbosityFor, type NewTestRun } from '../src/verify/test-run.js';
import { requirementsSection } from '../src/prset/requirements-section.js';
import { plainFlag } from '../src/prset/plain.js';

describe('what the runner says about one test file', () => {
  it('reads vitest per file: passed, failed, errored on load, skipped, and absent', () => {
    expect(fileOutcome(' ✓ src/a.test.ts (3 tests) 4ms', 'src/a.test.ts', 'vitest')).toBe('passed');
    expect(fileOutcome(' ❯ src/a.test.ts (3 tests | 1 failed) 5ms', 'src/a.test.ts', 'vitest')).toBe('failed');
    expect(fileOutcome(' FAIL  src/a.test.ts [ src/a.test.ts ]\nError: Failed to resolve import "./missing"', 'src/a.test.ts', 'vitest')).toBe('errored');
    expect(fileOutcome(' ❯ src/a.test.ts (0 test)', 'src/a.test.ts', 'vitest')).toBe('errored');
    expect(fileOutcome(' ↓ src/a.test.ts (3 tests | 3 skipped)', 'src/a.test.ts', 'vitest')).toBe('not-run');
    expect(fileOutcome('No test files found, exiting with code 1\nfilter: src/a.test.tsx', 'src/a.test.tsx', 'vitest')).toBe('not-run');
  });

  it('reads jest per file, telling a failing test from a suite that could not run', () => {
    expect(fileOutcome('PASS src/a.test.js\nTests: 2 passed', 'src/a.test.js', 'jest')).toBe('passed');
    expect(fileOutcome('FAIL src/a.test.js\n  ● x\nTests: 1 failed', 'src/a.test.js', 'jest')).toBe('failed');
    expect(fileOutcome('FAIL src/a.test.js\n  ● Test suite failed to run\n  Cannot find module', 'src/a.test.js', 'jest')).toBe('errored');
    expect(fileOutcome('No tests found, exiting with code 1', 'src/a.test.js', 'jest')).toBe('not-run');
  });

  it('reads pytest verbose output: pass, fail, collection error, nothing collected', () => {
    expect(fileOutcome('tests/test_a.py::test_x PASSED   [100%]', 'tests/test_a.py', 'pytest')).toBe('passed');
    expect(fileOutcome('tests/test_a.py::test_x FAILED   [ 50%]\ntests/test_a.py::test_y PASSED', 'tests/test_a.py', 'pytest')).toBe('failed');
    expect(fileOutcome('_____ ERROR collecting tests/test_a.py _____\nModuleNotFoundError: No module named x\nERROR tests/test_a.py - ModuleNotFoundError', 'tests/test_a.py', 'pytest')).toBe('errored');
    expect(fileOutcome('no tests ran in 0.01s\nERROR: file or directory not found: tests/test_a.py', 'tests/test_a.py', 'pytest')).toBe('not-run');
    expect(fileOutcome('tests/test_a.py::test_x SKIPPED', 'tests/test_a.py', 'pytest')).toBe('not-run');
  });

  it('does not read a runner it has no per-file format for', () => {
    expect(fileOutcome('ok', 'x_test.go', 'gotest')).toBe('unknown');
    expect(readsPerFile('gotest')).toBe(false);
    expect(readsPerFile(null)).toBe(false);
    expect(verbosityFor('pytest')).toBe(' -v -v');
    expect(verbosityFor('vitest')).toBe('');
    expect(fileOutcomes('✓ a.test.ts (1 test) 1ms', ['a.test.ts', 'b.test.ts'], 'vitest')).toEqual({ 'a.test.ts': 'passed', 'b.test.ts': 'not-run' });
  });

  it('turns a base outcome into a verdict: a missing run is never a failure', () => {
    expect(baseVerdict('failed', true)).toBe('fails');
    expect(baseVerdict('errored', true)).toBe('fails');
    expect(baseVerdict('passed', true)).toBe('passes');
    expect(baseVerdict('not-run', true)).toBe('could-not-run');
    expect(baseVerdict('unknown', true)).toBe('could-not-run');
    expect(baseVerdict('failed', false)).toBe('could-not-run');
    expect(baseVerdict(undefined, true)).toBe('could-not-run');
  });
});

const reqs: Requirement[] = [{ id: 'R-1', text: 'the badge shows the stock', source: 'show the stock' }];
const claim = (where: string): ProofClaim => ({ requirement: 'R-1', kind: 'test', where });
const run = (over: Partial<NewTestRun>): NewTestRun => ({ repo: 'web', path: 'src/badge.test.ts', collected: true, passesOnCandidate: true, base: 'fails', ...over });
const facts = (newTests: NewTestRun[], over: Partial<RequirementFacts> = {}): RequirementFacts => ({
  planKind: 'feature',
  changed: [{ repo: 'web', path: 'src/badge.test.ts' }],
  changedTests: [{ repo: 'web', path: 'src/badge.test.ts' }],
  r1Tests: [],
  newTests,
  unitsPassed: true,
  ...over,
});
const row = (f: RequirementFacts) => decideRequirements(reqs, [claim('src/badge.test.ts::shows it')], f).rows[0]!;

describe('requirements of a feature, judged by what the new tests did on the base', () => {
  it('is shown when the new test file fails on the base and passes on the candidate', () => {
    const r = row(facts([run({})]));
    expect(r.status).toBe('shown');
    expect(r.proof).toContain('T1:web:new-tests-fail-on-base');
    expect(r.proof).toContain('whole file');
  });

  it('stays "a change was made" when the file also passes without the change', () => {
    const r = row(facts([run({ base: 'passes' })]));
    expect(r.status).toBe('change-made');
    expect(r.reason).toContain('also passes without the change, so it does not show the new behaviour');
  });

  it('says plainly that the base could not run it, and does not call it shown', () => {
    const r = row(facts([run({ base: 'could-not-run' })]));
    expect(r.status).toBe('change-made');
    expect(r.reason).toContain('could not be run on the base commit');
  });

  it('is claimed only when the runner never ran the file, and the reason says why', () => {
    const r = row(facts([run({ collected: false, passesOnCandidate: false, base: 'could-not-run' })]));
    expect(r.status).toBe('claimed-only');
    expect(r.reason).toContain('did not run src/badge.test.ts');
  });

  it('keeps the old wording when nothing was learned (a runner read per file is not available)', () => {
    const r = row(facts([run({ collected: null, passesOnCandidate: null, base: 'not-checked' })]));
    expect(r.status).toBe('change-made');
    expect(r.proof).toContain('not shown to fail before the change');
  });

  it('a bug ticket still needs the R1 pair, and an uncollected file is claimed only there too', () => {
    const bug = decideRequirements(reqs, [claim('src/badge.test.ts')], facts([run({ base: 'not-checked' })], { planKind: 'bug' })).rows[0]!;
    expect(bug.status).toBe('claimed-only');
    const lost = decideRequirements(reqs, [claim('src/badge.test.ts')], facts([run({ collected: false, base: 'not-checked' })], { planKind: 'bug' })).rows[0]!;
    expect(lost.reason).toContain('did not run');
  });

  it('a test that fails on the candidate (unit tests red) is never shown', () => {
    const r = row(facts([run({})], { unitsPassed: false }));
    expect(r.status).toBe('claimed-only');
  });
});

describe('how a PR says it', () => {
  it('names the per-file granularity under the table and writes the not-collected flag as one sentence', () => {
    const result = decideRequirements(reqs, [claim('src/badge.test.ts')], facts([run({})]));
    const lines = requirementsSection({ requirements: result } as never, { valid: false } as never).join('\n');
    expect(lines).toContain('judged by its whole file');
    const text = plainFlag({ kind: 'test-not-collected', repo: 'web', file: 'src/a.test.tsx', detail: "The change adds src/a.test.tsx but the repo's test runner did not run it (its include pattern may not match this file name); the tests in it prove nothing until it is collected." });
    expect(text).toContain('did not run it');
    expect(ProofClaimSchema.safeParse(claim('x')).success).toBe(true);
  });
});
