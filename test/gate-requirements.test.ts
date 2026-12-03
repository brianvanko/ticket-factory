import { describe, expect, it } from 'vitest';
import type { ProofClaim, Requirement } from '../src/plan/requirements.js';
import { decideRequirements, type RequirementFacts } from '../src/verify/requirements.js';
import type { NewTestRun } from '../src/verify/test-run.js';

const reqs: Requirement[] = [{ id: 'R-1', text: 'a', source: 'a' }, { id: 'R-2', text: 'b', source: 'b' }];
const claim = (requirement: string, where: string): ProofClaim => ({ requirement, kind: 'test', where });
const run = (repo: string, path: string, base: NewTestRun['base']): NewTestRun => ({ repo, path, collected: true, passesOnCandidate: true, base });

const facts = (over: Partial<RequirementFacts>): RequirementFacts => ({
  planKind: 'bug',
  changed: [],
  changedTests: [],
  r1Tests: [],
  unitsPassed: true,
  ...over,
});

describe('a requirement is shown by the file that failed on the base, not by a sibling that did not', () => {
  const both = [{ repo: 'api', path: 'src/real.test.ts' }, { repo: 'api', path: 'src/trivial.test.ts' }];

  it('does not mark a trivial test shown just because the repo set failed on the base (R1 is per repo)', () => {
    const f = facts({ changed: both, changedTests: both, r1Tests: both, newTests: [run('api', 'src/real.test.ts', 'fails'), run('api', 'src/trivial.test.ts', 'passes')] });
    const r = decideRequirements(reqs, [claim('R-1', 'src/real.test.ts::rejects it'), claim('R-2', 'src/trivial.test.ts::adds nothing')], f);
    expect(r.rows[0]!.status).toBe('shown');
    expect(r.rows[1]!.status).toBe('change-made');
    expect(r.rows[1]!.reason).toContain('also passes without the change');
  });

  it('keeps the repo-level proof when no per-file result on the base exists (a bug ticket)', () => {
    const f = facts({ changed: both, changedTests: both, r1Tests: both });
    expect(decideRequirements(reqs, [claim('R-1', 'src/real.test.ts::x')], f).rows[0]!.status).toBe('shown');
    const g = facts({ changed: both, changedTests: both, r1Tests: both, newTests: [{ ...run('api', 'src/real.test.ts', 'not-checked') }] });
    expect(decideRequirements(reqs, [claim('R-1', 'src/real.test.ts::x')], g).rows[0]!.status).toBe('shown');
  });
});

describe('a claim names one file in one repo', () => {
  const two = [{ repo: 'a', path: 'a/x.test.ts' }, { repo: 'b', path: 't/x.test.ts' }];

  it('is claimed only, and says so, when a bare name fits changed files in two repos', () => {
    const f = facts({ changed: two, changedTests: two, r1Tests: [{ repo: 'b', path: 't/x.test.ts' }] });
    const r = decideRequirements(reqs, [claim('R-1', 'x.test.ts::works')], f).rows[0]!;
    expect(r.status).toBe('claimed-only');
    expect(r.reason).toContain('more than one changed file');
  });

  it('is shown when the name is unique, or the full path or the repo-prefixed path is given', () => {
    const f = facts({ changed: two, changedTests: two, r1Tests: [{ repo: 'b', path: 't/x.test.ts' }] });
    expect(decideRequirements(reqs, [claim('R-1', 't/x.test.ts::works')], f).rows[0]!.status).toBe('shown');
    expect(decideRequirements(reqs, [claim('R-1', 'b/t/x.test.ts::works')], f).rows[0]!.status).toBe('shown');
    const one = facts({ changed: [two[1]!], changedTests: [two[1]!], r1Tests: [two[1]!] });
    expect(decideRequirements(reqs, [claim('R-1', 'x.test.ts::works')], one).rows[0]!.status).toBe('shown');
  });

  it('does not let the same path in another repo stand in for this one', () => {
    const same = [{ repo: 'a', path: 'src/x.test.ts' }, { repo: 'b', path: 'src/x.test.ts' }];
    const f = facts({ changed: same, changedTests: same, r1Tests: [{ repo: 'b', path: 'src/x.test.ts' }] });
    expect(decideRequirements(reqs, [claim('R-1', 'src/x.test.ts::works')], f).rows[0]!.status).toBe('claimed-only');
    expect(decideRequirements(reqs, [claim('R-1', 'b/src/x.test.ts::works')], f).rows[0]!.status).toBe('shown');
    expect(decideRequirements(reqs, [claim('R-1', 'a/src/x.test.ts::works')], f).rows[0]!.status).not.toBe('shown');
  });

  it('is claimed only when the named file was not changed', () => {
    const f = facts({ changed: two, changedTests: two });
    expect(decideRequirements(reqs, [claim('R-1', 'nope.test.ts::x')], f).rows[0]!.reason).toContain('was not added or changed');
  });
});
