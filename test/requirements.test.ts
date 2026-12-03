import { describe, expect, it } from 'vitest';
import { ProofClaimSchema, type ProofClaim, type Requirement } from '../src/plan/requirements.js';
import { AgentNoteSchema } from '../src/verify/evidence.js';
import { decideRequirements, hasOpenRequirements, proofPath, summarise, type RequirementFacts } from '../src/verify/requirements.js';

const reqs: Requirement[] = [
  { id: 'R-1', text: 'a merged quantity above 999 is rejected', source: 'the merged total is not checked' },
  { id: 'R-2', text: 'the message names the sku', source: 'with a message that names the sku' },
];

const facts = (over: Partial<RequirementFacts> = {}): RequirementFacts => ({
  planKind: 'bug',
  changed: [
    { repo: 'api', path: 'src/pricing.ts' },
    { repo: 'api', path: 'src/pricing.test.ts' },
  ],
  changedTests: [{ repo: 'api', path: 'src/pricing.test.ts' }],
  r1Tests: [{ repo: 'api', path: 'src/pricing.test.ts' }],
  unitsPassed: true,
  ...over,
});

const test = (requirement: string, where: string): ProofClaim => ({ requirement, kind: 'test', where });

describe('what shows a requirement of the ticket is done', () => {
  it('is shown when a test the patch changed failed on the base and passes on the candidate', () => {
    const r = decideRequirements(reqs, [test('R-1', 'src/pricing.test.ts::rejects a merged quantity above 999'), test('R-2', 'src/pricing.test.ts::names the sku')], facts());
    expect(r.listed).toBe(true);
    expect(r.rows.map((x) => x.status)).toEqual(['shown', 'shown']);
    expect(r.rows[0]!.proof).toContain('R1:api:new-tests-fail-on-base');
    expect(summarise(r)).toEqual({ total: 2, shown: 2, changeMade: 0, open: [] });
    expect(hasOpenRequirements(r)).toBe(false);
  });

  it('is claimed only when the named file was not changed by the patch (the FAC-31 case)', () => {
    const r = decideRequirements(reqs, [test('R-1', 'tests/conftest.py::test_opt_in'), test('R-2', 'src/pricing.test.ts::names the sku')], facts());
    expect(r.rows[0]!.status).toBe('claimed-only');
    expect(r.rows[0]!.reason).toContain('was not added or changed by this patch');
    expect(r.rows[1]!.status).toBe('shown');
    expect(summarise(r).open).toEqual(['R-1']);
    expect(hasOpenRequirements(r)).toBe(true);
  });

  it('is claimed only when the changed tests did not fail on the base (reproduction grade R0)', () => {
    const r = decideRequirements([reqs[0]!], [test('R-1', 'src/pricing.test.ts')], facts({ r1Tests: [] }));
    expect(r.rows[0]!.status).toBe('claimed-only');
    expect(r.rows[0]!.reason).toContain('fail on the base');
  });

  it('is only "a change was made" for a test of a feature, whose unit tests pass but which is not shown to fail first', () => {
    const r = decideRequirements([reqs[0]!], [test('R-1', 'src/pricing.test.ts')], facts({ planKind: 'feature', r1Tests: [] }));
    expect(r.rows[0]!.status).toBe('change-made');
    const failing = decideRequirements([reqs[0]!], [test('R-1', 'src/pricing.test.ts')], facts({ planKind: 'feature', r1Tests: [], unitsPassed: false }));
    expect(failing.rows[0]!.status).toBe('claimed-only');
  });

  it('does not take a changed file that is not a test file as a test', () => {
    const r = decideRequirements([reqs[0]!], [test('R-1', 'src/pricing.ts::something')], facts());
    expect(r.rows[0]!.status).toBe('claimed-only');
    expect(r.rows[0]!.reason).toContain('not a test file');
  });

  it('a diff proof is a change made if the file changed, claimed only if not', () => {
    const r = decideRequirements(reqs, [{ requirement: 'R-1', kind: 'diff', where: 'src/pricing.ts' }, { requirement: 'R-2', kind: 'diff', where: 'src/other.ts' }], facts());
    expect(r.rows.map((x) => x.status)).toEqual(['change-made', 'claimed-only']);
  });

  it('is shown by a reproduction journey only when it failed on the base and passes on the candidate', () => {
    const j: ProofClaim = { requirement: 'R-1', kind: 'journey', where: 'cart total' };
    expect(decideRequirements([reqs[0]!], [j], facts({ reproJourney: { name: 'cart total', shown: true } })).rows[0]!.status).toBe('shown');
    expect(decideRequirements([reqs[0]!], [j], facts({ reproJourney: { name: 'cart total', shown: false } })).rows[0]!.status).toBe('claimed-only');
    expect(decideRequirements([reqs[0]!], [j], facts()).rows[0]!.status).toBe('claimed-only');
    expect(decideRequirements([reqs[0]!], [j], facts({ reproJourney: { name: 'other', shown: true } })).rows[0]!.status).toBe('claimed-only');
  });

  it("is shown by the owner's acceptance cases only when they ran and all passed, and never names their content", () => {
    const a: ProofClaim = { requirement: 'R-1', kind: 'acceptance', where: 'the cases' };
    const ok = decideRequirements([reqs[0]!], [a], facts({ acceptance: { status: 'passed', total: 3, passed: 3, failedCases: [] } }));
    expect(ok.rows[0]!.status).toBe('shown');
    expect(ok.rows[0]!.proof).toBe('3 of 3 acceptance cases written by the owner passed');
    expect(decideRequirements([reqs[0]!], [a], facts({ acceptance: { status: 'failed', total: 3, passed: 2, failedCases: [2] } })).rows[0]!.status).toBe('claimed-only');
    expect(decideRequirements([reqs[0]!], [a], facts()).rows[0]!.status).toBe('claimed-only');
  });

  it('takes the strongest proof that held when a requirement has several claims', () => {
    const r = decideRequirements([reqs[0]!], [{ requirement: 'R-1', kind: 'diff', where: 'src/pricing.ts' }, test('R-1', 'src/pricing.test.ts::x'), test('R-1', 'nope.test.ts')], facts());
    expect(r.rows[0]!.status).toBe('shown');
  });

  it('is not shown when nothing maps to it, and the agent saying "done" changes nothing', () => {
    const r = decideRequirements(reqs, [test('R-1', 'src/pricing.test.ts::x')], facts());
    expect(r.rows[1]!.status).toBe('not-shown');
    expect(r.rows[1]!.reason).toBe('nothing maps to it');
  });

  it('counts a plan with no requirements as not mapped', () => {
    const r = decideRequirements([], [test('R-1', 'src/pricing.test.ts')], facts());
    expect(r).toEqual({ listed: false, rows: [] });
    expect(hasOpenRequirements(r)).toBe(true);
    expect(hasOpenRequirements(undefined)).toBe(true);
  });

  it('matches a path with or without a folder prefix and a leading ./', () => {
    expect(proofPath('./src/a.test.ts::case')).toBe('src/a.test.ts');
    const r = decideRequirements([reqs[0]!], [test('R-1', 'pricing.test.ts::case')], facts());
    expect(r.rows[0]!.status).toBe('shown');
  });

  it('keeps email addresses out of the rows', () => {
    const r = decideRequirements([{ id: 'R-1', text: 'mail ada@example.test on failure', source: 'send ada@example.test a note' }], [], facts());
    expect(JSON.stringify(r)).not.toContain('ada@example.test');
  });
});

describe('the coder note', () => {
  it('keeps well-formed proofs and drops malformed ones, so the requirement they named reads as not shown', () => {
    const note = AgentNoteSchema.parse({ proofs: [{ requirement: 'R-1', kind: 'test', where: 'a.test.ts' }, { requirement: 'one', kind: 'test', where: 'x' }, { nope: true }] });
    expect(note.proofs).toEqual([{ requirement: 'R-1', kind: 'test', where: 'a.test.ts' }]);
    expect(AgentNoteSchema.parse({}).proofs).toEqual([]);
  });

  it('accepts only the four kinds', () => {
    expect(ProofClaimSchema.safeParse({ requirement: 'R-1', kind: 'vibes', where: 'x' }).success).toBe(false);
  });
});
