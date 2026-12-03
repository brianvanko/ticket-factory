import { describe, expect, it } from 'vitest';
import { PlanSchema } from '../src/plan/schema.js';
import { attention, attentionFull } from '../src/prset/plain.js';
import { MAX_ATTENTION, renderPrBody, verdictLine, type RenderInput } from '../src/prset/render.js';
import { manifest, PLAN } from './helpers.js';

const plan = PlanSchema.parse({ ...PLAN, summary: 'Adds a generator that turns a spec into types. It changes nothing else.' });
const base = manifest({ ticket: 'T-1', round: 0, plan, repos: [{ name: 'api', baseSha: 'a', headSha: 'b' }], pinned: {}, outDir: '' });
const ticket = { id: 'T-1', title: 'Add a generator', description: 'd', kind: 'chore', labels: [] } as unknown as RenderInput['ticket'];
const member = { repo: 'api', number: 4, branch: 'factory/T-1', headSha: 'c'.repeat(40) };
const approve = (): RenderInput['review'] => ({ valid: true, review: { verdict: 'approve', reliedOn: ['L4:check'], comments: ['Fine.'], fixable: [], followUps: [], requirements: [] } as never, problems: [] });
const input = (o: Partial<RenderInput> = {}): RenderInput => ({ ticket, plan, evidence: base, review: approve(), members: [member], mergeOrder: ['api'], claims: {}, ...o });

type Row = { id: string; text: string; source: string; status: 'shown' | 'not-shown' | 'claimed-only' | 'violated'; proof: string; reason?: string };
const rows = (n: number): Row[] => Array.from({ length: n }, (_, i) => ({ id: `R-${i + 1}`, text: `requirement number ${i + 1} says something`, source: '', status: 'not-shown' as const, proof: '', reason: 'nothing maps to it' }));
const withReqs = (r: Row[]) => ({ ...base, gate: 'flagged' as const, requirements: { listed: true, rows: r } });
const reviewSays = (met: string[], notMet: string[] = []): RenderInput['review'] => ({
  valid: true,
  review: { verdict: 'approve', reliedOn: ['L4:check'], comments: [], fixable: [], followUps: [], requirements: [...met.map((id) => ({ id, verdict: 'met' })), ...notMet.map((id) => ({ id, verdict: 'not_met' }))] } as never,
  problems: [],
});

describe('the verdict line', () => {
  it('says merge-ready, needs your eye or failed, with the number of things to look at', () => {
    expect(verdictLine('pass', 0)).toContain('Merge-ready');
    expect(verdictLine('pass', 2)).toContain('Needs your eye');
    expect(verdictLine('flagged', 1)).toBe('👀 **Needs your eye.** 1 thing to look at, listed below.');
    expect(verdictLine('flagged', 7)).toContain('7 things');
    expect(verdictLine('fail', 0)).toContain('Failed');
  });

  it('is the second thing on the page, before what the change does', () => {
    const body = renderPrBody(input(), 'api');
    expect(body.split('\n')[2]).toContain('Merge-ready');
  });
});

describe('requirements the plane could not show', () => {
  it('are one bullet however many there are, naming how many the reviewer judged met', () => {
    const ev = withReqs(rows(30));
    const items = attention(ev, reviewSays(['R-1', 'R-2', 'R-3']));
    const grouped = items.filter((t) => /not proven by a test the plane ran/.test(t));
    expect(grouped).toHaveLength(1);
    expect(grouped[0]).toContain('30 of 30 requirements are not proven by a test the plane ran; the reviewer judged 3 of them met');
    expect(items).toHaveLength(1);
    // every requirement is still listed on its own line in the full list and in the table
    expect(attentionFull(ev, reviewSays([])).filter((t) => /^R-\d+ /.test(t))).toHaveLength(30);
  });

  it('leave a thing the reviewer says is NOT met, and a flagged item, as their own bullets that come first', () => {
    const ev = { ...withReqs(rows(10)), flags: [{ kind: 'assertions-removed', repo: 'api', file: 'a.spec.ts', detail: '1 assertion gone' }] };
    const items = attention(ev, reviewSays([], ['R-4']));
    expect(items[0]).toContain('The reviewer says a requirement is not met: R-4');
    expect(items[1]).toMatch(/Assertions removed/);
    expect(items[items.length - 1]).toContain('9 of 10 requirements are not proven');
  });

  it('keep a claimed-only or violated requirement on its own line', () => {
    const r: Row[] = [...rows(3), { id: 'R-9', text: 'only claimed', source: '', status: 'claimed-only', proof: 'x.test.ts', reason: 'the file was not run' }];
    const items = attention(withReqs(r), approve());
    expect(items.some((t) => t.startsWith('R-9 ("only claimed") is claimed only'))).toBe(true);
    expect(items.some((t) => /^3 of 4 requirements are not proven/.test(t))).toBe(true);
  });
});

describe('the page', () => {
  it('shows at most five things under "Needs your eye" and says where the rest are', () => {
    const reasons = Array.from({ length: 9 }, (_, i) => `reason number ${i + 1} to look at`);
    const body = renderPrBody(input({ evidence: { ...base, gate: 'flagged' as const, reasons } }), 'api');
    const section = body.slice(body.indexOf('### Needs your eye'), body.indexOf('<details>', body.indexOf('### Needs your eye')));
    expect(section.match(/^- /gm)).toHaveLength(MAX_ATTENTION + 1);
    expect(section).toContain('… and 4 more, listed under "Technical details".');
    expect(body).toContain('#### Everything that needs a look');
    for (let i = 1; i <= 9; i++) expect(body).toContain(`Reason number ${i} to look at`);
  });

  it('folds the requirements table and the checks table, and keeps what was asked of the ticket in the summary line', () => {
    const body = renderPrBody(input({ evidence: withReqs(rows(4)) }), 'api');
    expect(body).toContain('<summary>What the ticket asked for, and what shows it is done (0 of 4 shown by the plane)</summary>');
    expect(body).toContain('<summary>How it was checked</summary>');
    const firstFold = body.indexOf('<details>');
    expect(body.slice(0, firstFold)).not.toContain('| R-1 |');
    expect(body.slice(0, firstFold)).not.toContain('| Check | Result |');
  });

  it('shows the evidence between the result and "Needs your eye"', () => {
    const evidenceFolder = { api: { sha: 'e'.repeat(40), folder: 'factory-evidence/T-1', notes: [], files: [{ path: 'factory-evidence/T-1/gifs/j.gif', kind: 'gif' as const, url: 'https://example.invalid/j.gif' }] } };
    const body = renderPrBody(input({ evidenceFolder }), 'api');
    expect(body.indexOf('### Result')).toBeLessThan(body.indexOf('### Evidence'));
    expect(body.indexOf('### Evidence')).toBeLessThan(body.indexOf('### Needs your eye'));
  });

  it('says which campaign a step belongs to in one short line', () => {
    const step = { ...ticket, description: 'This is step 2 of 3 of campaign MIG-1: Move the client onto generated types.\nCampaign goal: g' } as RenderInput['ticket'];
    const body = renderPrBody(input({ ticket: step }), 'api');
    expect(body).toContain('_This is step 2 of 3 of campaign MIG-1: Move the client onto generated types._');
  });
});

describe('the requirements table', () => {
  it('never cuts a cell in the middle of a word', () => {
    const long = 'The generated file starts with a header saying it is GENERATED and must not be edited by hand and names the source spec path and the source repository and commit and the exact regenerate command that was used to make it';
    const r: Row[] = [{ id: 'R-1', text: long, source: long, status: 'not-shown', proof: '', reason: long }];
    const body = renderPrBody(input({ evidence: withReqs(r) }), 'api');
    const row = body.split('\n').find((l) => l.startsWith('| R-1 |'))!;
    const words = new Set(long.split(' '));
    for (const cellText of row.split(' | ').slice(1, 2)) {
      for (const w of cellText.replace(/…/g, '').replace(/\(ticket: "/g, '').replace(/"\)/g, '').split(' ').filter(Boolean)) expect(words.has(w) || w.endsWith(',')).toBe(true);
    }
    expect(row).toContain('…');
  });
});
