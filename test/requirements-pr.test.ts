import { describe, expect, it } from 'vitest';
import { PlanSchema } from '../src/plan/schema.js';
import { renderPrBody, type RenderInput } from '../src/prset/render.js';
import { manifest, PLAN } from './helpers.js';

const plan = PlanSchema.parse({ ...PLAN, summary: 'The order total is wrong. It reads dollars where the contract says cents.' });
const base = manifest({ ticket: 'BUG-1', round: 0, plan, repos: [{ name: 'api', baseSha: 'a', headSha: 'b' }], pinned: {}, outDir: '' });
const ticket = { id: 'BUG-1', title: 'Order total is wrong', description: 'd', kind: 'bug', labels: [] } as unknown as RenderInput['ticket'];
const member = { repo: 'api', number: 4, branch: 'factory/BUG-1', headSha: 'c'.repeat(40) };
const input = (o: Partial<RenderInput> = {}): RenderInput => ({
  ticket,
  plan,
  evidence: base,
  review: { valid: true, review: { verdict: 'approve', reliedOn: ['L4:check'], comments: ['Fixes the cause. More detail follows here.'], fixable: [], followUps: [] }, problems: [] },
  members: [member],
  mergeOrder: ['api'],
  claims: {},
  ...o,
});

const rows = [
  { id: 'R-1', text: 'a merged quantity above 999 is rejected', source: 'the merged total is not checked', status: 'shown' as const, proof: 'src/pricing.test.ts::rejects: failed on the base commit, passes on the candidate (checks R1:api:new-tests-fail-on-base and new-tests-pass-on-candidate)' },
  { id: 'R-2', text: 'the message names the sku', source: 'a message that names the sku', status: 'claimed-only' as const, proof: 'tests/conftest.py::x', reason: 'tests/conftest.py was not added or changed by this patch' },
  { id: 'R-3', text: 'nothing else changes', source: '', status: 'not-shown' as const, proof: '', reason: 'nothing maps to it' },
];
const withReqs = (r: { listed: boolean; rows: typeof rows }) => ({ ...base, requirements: r });

describe('what the ticket asked for, and what shows it is done', () => {
  it('shows the table right after the result and what needs a look, and the result says how many were shown', () => {
    const body = renderPrBody(input({ evidence: withReqs({ listed: true, rows }) }), 'api');
    expect(body.split('\n')[0]).toBe('## ✅ Bug fix: Order total is wrong (BUG-1)');
    expect(body).toContain('- Requirements shown by the plane: 1 of 3.');
    // The table is folded now: it follows "Needs your eye", and "How it was checked" follows it.
    expect(body.indexOf('### Needs your eye')).toBeLessThan(body.indexOf('<summary>What the ticket asked for, and what shows it is done (1 of 3 shown by the plane)</summary>'));
    expect(body.indexOf('<summary>What the ticket asked for')).toBeLessThan(body.indexOf('<summary>How it was checked</summary>'));
    expect(body).toContain('| R-1 | a merged quantity above 999 is rejected (ticket: "the merged total is not checked") | **shown** by the plane |');
    expect(body).toContain('| R-2 |');
    expect(body).toContain('**claimed only**');
    expect(body).toContain('tests/conftest.py was not added or changed by this patch');
    expect(body).toContain('**not shown**');
    expect(body).toContain('Shown by the plane: 1 of 3. Not shown: R-2, R-3.');
  });

  it('lists each requirement that is not shown under "Needs your eye", so a pass never reads as nothing outstanding', () => {
    const body = renderPrBody(input({ evidence: withReqs({ listed: true, rows }) }), 'api');
    const look = body.slice(body.indexOf('### Needs your eye'), body.indexOf('<summary>What the ticket asked for'));
    expect(look).toContain('R-2 ("the message names the sku") is claimed only');
    // the requirements the plane could not show are ONE line on the page; each is still listed in the folded technical details
    expect(look).toContain('1 of 3 requirements is not proven by a test the plane ran');
    expect(look).not.toContain('Nothing outstanding');
    expect(body).toContain('| R-3 | nothing else changes |');
  });

  it('says nothing is outstanding when every requirement is shown and the checks pass', () => {
    const body = renderPrBody(input({ evidence: withReqs({ listed: true, rows: [rows[0]!] }) }), 'api');
    expect(body).toContain('- Requirements shown by the plane: 1 of 1.');
    expect(body).toMatch(/### Needs your eye\n\nNothing outstanding\./);
  });

  it('says so when the plan listed no requirements', () => {
    const body = renderPrBody(input({ evidence: withReqs({ listed: false, rows: [] }) }), 'api');
    expect(body).toContain("- The plan listed no requirements, so the ticket's asks are not mapped to proof.");
    expect(body).toContain("The plan listed no requirements, so the ticket's asks are not mapped to any proof");
  });

  it('keeps the old text for a manifest from before requirements existed', () => {
    const body = renderPrBody(input(), 'api');
    expect(body.split('\n')[0]).toBe('## ✅ Bug fix: Order total is wrong (BUG-1)');
    expect(body).not.toContain('What the ticket asked for');
    expect(body).not.toContain('Requirements shown');
  });

  it("labels the reviewer's opinion as one, and puts a requirement it says is not met under the headline", () => {
    const review = { valid: true, review: { verdict: 'approve' as const, reliedOn: ['L4:check'], comments: ['ok'], fixable: [], followUps: [], requirements: [{ id: 'R-2', verdict: 'not_met' as const, looked: 'the change' }, { id: 'R-3', verdict: 'met' as const, looked: 'the diff' }] }, problems: [] };
    const body = renderPrBody(input({ evidence: withReqs({ listed: true, rows }), review }), 'api');
    expect(body).toContain('> ⚠ The reviewer says this requirement of the ticket is **not met**: R-2.');
    expect(body).toContain('the reviewer says it is **NOT met**');
    expect(body).toContain("the reviewer says it is met (a model's opinion, not proof)");
    // The opinion never turns an unshown requirement into a shown one.
    expect(body).toContain('Shown by the plane: 1 of 3.');
  });

  it('ignores the reviewer on a requirement when the review is not backed by passing evidence', () => {
    const review = { valid: false, review: { verdict: 'approve' as const, reliedOn: ['x'], comments: [], fixable: [], followUps: [], requirements: [{ id: 'R-2', verdict: 'not_met' as const, looked: '' }] }, problems: ['x'] };
    const body = renderPrBody(input({ evidence: withReqs({ listed: true, rows }), review }), 'api');
    expect(body).not.toContain('The reviewer says this requirement');
  });

  it('escapes pipes and hides email addresses in the table', () => {
    const odd = [{ id: 'R-1', text: 'mail ada@example.test | then stop', source: '', status: 'not-shown' as const, proof: '', reason: 'nothing maps to it' }];
    const body = renderPrBody(input({ evidence: withReqs({ listed: true, rows: odd }) }), 'api');
    expect(body).not.toContain('ada@example.test');
    expect(body).toContain('\\|');
  });
});
