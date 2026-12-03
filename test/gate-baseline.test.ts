import { describe, expect, it } from 'vitest';
import { compareToBase, failingTests } from '../src/verify/baseline.js';
import { feedbackFor, type EvidenceManifest } from '../src/verify/evidence.js';

describe('comparing failures with the base when the ids are not test names', () => {
  it('compares by test name when the ids are test names', () => {
    expect(compareToBase(new Set(['a.test.ts > s > one']), new Set(['a.test.ts > s > one', 'a.test.ts > s > two']), true)).toEqual({ inherited: true, added: [], byTest: true });
    expect(compareToBase(new Set(['a.test.ts > s > new']), new Set(['a.test.ts > s > old']), true)).toMatchObject({ inherited: false, byTest: true, added: ['a.test.ts > s > new'] });
    expect(compareToBase(new Set(['tests/test_a.py::test_new']), new Set(['tests/test_a.py::test_old']), true).inherited).toBe(false);
  });

  it('does not claim a test-by-test comparison from file-level ids (jest prints one FAIL line per file)', () => {
    const log = (file: string) => `FAIL ${file}\n  ● suite › a test\n`;
    const base = failingTests(log('src/a.test.ts'));
    const cand = failingTests(log('src/a.test.ts'));
    expect([...base]).toEqual(['src/a.test.ts']);
    // The same file fails on both sides, but a new regression in it cannot be told from the old failure.
    expect(compareToBase(cand, base, true)).toEqual({ inherited: true, added: [], byTest: false });
    // A different file failing on the candidate is still plainly new.
    expect(compareToBase(failingTests(log('src/b.test.ts')), base, true)).toMatchObject({ inherited: false, byTest: true, added: ['src/b.test.ts'] });
  });

  it('says exit codes only when the candidate gave no ids (go, cargo and others print none)', () => {
    expect(compareToBase(new Set(), new Set(['src/a.test.ts']), true)).toEqual({ inherited: true, added: [], byTest: false });
    expect(compareToBase(new Set(), new Set(), true)).toEqual({ inherited: true, added: [], byTest: false });
  });
});

describe('what the coder is told about a check that is red on the base too', () => {
  const evidence = (note: string): EvidenceManifest =>
    ({
      reached: 'L0',
      target: 'L1',
      levels: [{ level: 'L1', status: 'failed', checks: [{ id: 'L1:api:unit', command: 'pnpm test', exitCode: 1, passed: false, durationMs: 1, baselineRed: true, note }] }],
      repro: { grade: 'R0', detail: '', failedOnBase: null, passedOnCandidate: null },
      sealed: { status: 'passed', total: 0, passed: 0, failedCases: [] },
      flags: [],
    }) as unknown as EvidenceManifest;

  it('tells the coder not to chase failures that were compared test by test and all fail on the base', () => {
    const text = feedbackFor(evidence('every failing test also fails on the base commits'));
    expect(text).toContain('Do not try to fix it');
  });

  it('does not tell the coder to ignore failures that could not be compared test by test', () => {
    const text = feedbackFor(evidence('the same command also fails on the base commits (failing tests could not be compared by name, so only the exit codes were)'));
    expect(text).not.toContain('Do not try to fix it');
    expect(text).toContain('could not be compared test by test');
    expect(text).toContain('did not add a new failure');
  });
});
