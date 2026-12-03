import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkCoverage, hasStory, hasTest, type CriterionClaim } from '../src/design/coverage.js';
import { AgentNoteSchema, decideGate, feedbackFor, type EvidenceManifest } from '../src/verify/evidence.js';

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'factory-cov-'));
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  return dir;
}
const dir = repo({
  'components/badge.test.tsx': "it('renders the success tone', () => {});\ntest(\"keeps the muted look\", () => {});\nit.skip('skipped one', () => {});",
  'components/badge.stories.tsx': 'export const Success = {};\nexport function Muted() {}',
  'components/badge.tsx': 'export const Badge = 1;',
});
const criteria = ['Accepts success', 'Green background', 'Looks right to a designer'];
const claim = (c: Partial<CriterionClaim> & { n: number }): CriterionClaim => ({ tests: [], stories: [], ...c });

describe('hasTest and hasStory', () => {
  it('find literal test names in any quote style and exported stories', () => {
    expect(hasTest("it('a b', () => {})", 'a b')).toBe(true);
    expect(hasTest('test("a b", () => {})', 'a b')).toBe(true);
    expect(hasTest("it('a b', () => {})", 'a')).toBe(false);
    expect(hasTest("// it('a b')", 'zzz')).toBe(false);
    expect(hasStory('export const Success = {};', 'Success')).toBe(true);
    expect(hasStory('export { Success }', 'Success')).toBe(true);
    expect(hasStory('const Success = {};', 'Success')).toBe(false);
  });
});

describe('checkCoverage', () => {
  it('passes when every criterion names a test or story that exists', () => {
    const r = checkCoverage(['a', 'b'], [claim({ n: 1, tests: [{ file: 'components/badge.test.tsx', name: 'renders the success tone' }] }), claim({ n: 2, stories: [{ file: 'components/badge.stories.tsx', name: 'Success' }] })], [dir]);
    expect(r.status).toBe('passed');
    expect(r.rows.map((x) => x.how)).toEqual(['test', 'story']);
  });

  it('fails a criterion nobody mapped, and says so', () => {
    const r = checkCoverage(criteria, [claim({ n: 1, stories: [{ file: 'components/badge.stories.tsx', name: 'Success' }] })], [dir]);
    expect(r.status).toBe('failed');
    expect(r.rows[1]).toMatchObject({ how: 'none', detail: 'no test or story is named for it' });
  });

  it('fails a claim that points at a test, story or file that is not there', () => {
    const bad = checkCoverage(['a', 'b', 'c', 'd'], [
      claim({ n: 1, tests: [{ file: 'components/badge.test.tsx', name: 'made up' }] }),
      claim({ n: 2, stories: [{ file: 'components/badge.stories.tsx', name: 'Nope' }] }),
      claim({ n: 3, tests: [{ file: 'components/missing.test.tsx', name: 'x' }] }),
      claim({ n: 4, tests: [{ file: 'components/badge.tsx', name: 'x' }] }),
    ], [dir]);
    expect(bad.status).toBe('failed');
    expect(bad.rows.map((r) => r.detail)).toEqual([
      'components/badge.test.tsx has no test named "made up"',
      'components/badge.stories.tsx exports no story Nope',
      'components/missing.test.tsx does not exist in the candidate',
      'components/badge.tsx is not a test file',
    ]);
  });

  it('refuses paths that leave the repo', () => {
    const r = checkCoverage(['a'], [claim({ n: 1, tests: [{ file: '../x.test.ts', name: 'x' }] })], [dir]);
    expect(r.rows[0]!.detail).toMatch(/outside the repo/);
  });

  it('flags, but does not fail, a criterion waived with a reason', () => {
    const r = checkCoverage(criteria, [
      claim({ n: 1, tests: [{ file: 'components/badge.test.tsx', name: 'renders the success tone' }] }),
      claim({ n: 2, stories: [{ file: 'components/badge.stories.tsx', name: 'Muted' }] }),
      claim({ n: 3, waived: 'needs a designer' }),
    ], [dir]);
    expect(r.status).toBe('flagged');
    expect(r.rows[2]).toMatchObject({ how: 'waived', ok: false });
  });

  it('a waiver does not rescue a claim that is simply wrong when a real mapping is also missing', () => {
    const r = checkCoverage(['a'], [claim({ n: 1, tests: [{ file: 'components/badge.test.tsx', name: 'made up' }], waived: 'cannot test' })], [dir]);
    expect(r.rows[0]!.how).toBe('waived');
    expect(r.status).toBe('flagged');
  });

  it('looks in every changed repo', () => {
    const other = repo({ 'x/y.test.ts': "it('here', () => {})" });
    expect(checkCoverage(['a'], [claim({ n: 1, tests: [{ file: 'x/y.test.ts', name: 'here' }] })], [dir, other]).status).toBe('passed');
  });
});

describe('the gate and criteria coverage', () => {
  const base = {
    plan: { kind: 'feature' as const, targetLevel: 'L1' as const, doneMeans: 'x', repro: undefined },
    levels: [{ level: 'L0' as const, status: 'passed' as const, checks: [] }, { level: 'L1' as const, status: 'passed' as const, checks: [{ id: 'L1:web:unit', repo: 'web', command: 't', passed: true, exitCode: 0, durationMs: 1 }] }],
    repro: { grade: 'R0' as const, detail: '', failedOnBase: null, passedOnCandidate: null },
    sealed: { status: 'did_not_run' as const, total: 0, passed: 0, failedCases: [], notApplicable: true },
    flags: [],
    acceptance: { status: 'passed' as const, total: 1, passed: 1, failedCases: [] },
    acceptanceRequired: true,
  };
  it('fails when a criterion has no test or story, flags a waiver, and passes a full mapping', () => {
    const failed = decideGate({ ...base, criteria: checkCoverage(['a'], [], [dir]) });
    expect(failed.gate).toBe('fail');
    expect(failed.reasons.join(' ')).toMatch(/no test or story that shows them: #1/);
    const flagged = decideGate({ ...base, criteria: checkCoverage(['a'], [claim({ n: 1, waived: 'by eye' })], [dir]) });
    expect(flagged.gate).toBe('flagged');
    const ok = decideGate({ ...base, criteria: checkCoverage(['a'], [claim({ n: 1, stories: [{ file: 'components/badge.stories.tsx', name: 'Success' }] })], [dir]) });
    expect(ok.gate).toBe('pass');
  });
  it('feeds an unmapped criterion back to the coder', () => {
    const m = { gate: 'fail', reasons: [], flags: [], levels: [], repro: base.repro, sealed: base.sealed, criteria: checkCoverage(['Green background'], [], [dir]) } as unknown as EvidenceManifest;
    expect(feedbackFor(m)).toMatch(/criterion #1 \("Green background"\) has no test or story/);
  });
  it('is part of what the agent may write', () => {
    expect(AgentNoteSchema.parse({ criteria: [{ n: 1, tests: [{ file: 'a.test.ts', name: 'x' }] }] }).criteria[0]!.stories).toEqual([]);
    expect(AgentNoteSchema.parse({}).criteria).toEqual([]);
  });
});
