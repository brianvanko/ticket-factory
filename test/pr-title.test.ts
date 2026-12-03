import { describe, expect, it } from 'vitest';
import { approve, newCampaign, stepTicket } from '../src/campaign/engine.js';
import { CampaignSchema } from '../src/campaign/model.js';
import { PlanSchema } from '../src/plan/schema.js';
import { capAtWord } from '../src/prset/plain.js';
import { MAX_TITLE, prTitle, renderPrBody, type RenderInput } from '../src/prset/render.js';
import { manifest, PLAN } from './helpers.js';

const plan = PlanSchema.parse({ ...PLAN, summary: 'Adds a generator.' });
const base = manifest({ ticket: 'T-1', round: 0, plan, repos: [{ name: 'api', baseSha: 'a', headSha: 'b' }], pinned: {}, outDir: '' });
const longTitle = 'A campaign of three pull requests, all in one repository. (1) Add a generator that uses only the standard library, plus a copy of the spec and its generated types; no client changes. (2) Move the client onto those types.';

describe('capping a title at a word', () => {
  it('leaves a short text alone and never cuts mid-word', () => {
    expect(capAtWord('Short title', 40)).toBe('Short title');
    const cut = capAtWord('Generate typed clients from the published specification files', 30);
    expect(cut.length).toBeLessThanOrEqual(30);
    expect(cut.endsWith('…')).toBe(true);
    // Every word in the cut text is a whole word of the original.
    const original = new Set('Generate typed clients from the published specification files'.split(' '));
    for (const w of cut.replace(/…$/, '').split(' ')) expect(original.has(w)).toBe(true);
  });

  it('collapses whitespace and survives a single very long word', () => {
    expect(capAtWord('a   b\n c', 20)).toBe('a b c');
    expect(capAtWord('x'.repeat(200), 20).length).toBeLessThanOrEqual(20);
  });
});

describe('the PR title is short', () => {
  it('is at most the limit, however long the ticket title is, and keeps the id, repo and gate', () => {
    const t = prTitle({ id: 'MIG1S1-3', title: longTitle, description: 'd', kind: 'chore', labels: [] } as unknown as RenderInput['ticket'], 'acme-storefront', base);
    expect(t.length).toBeLessThanOrEqual(MAX_TITLE);
    expect(t.startsWith('[MIG1S1-3] ')).toBe(true);
    expect(t).toContain('(acme-storefront)');
    expect(t).toMatch(/· (passed|needs review|failed)$/);
  });

  it('puts the capped title, not the whole text, in the first heading', () => {
    const ticket = { id: 'T-1', title: longTitle, description: 'd', kind: 'chore', labels: [] } as unknown as RenderInput['ticket'];
    const body = renderPrBody({ ticket, plan, evidence: base, review: { valid: false, problems: [], review: null } as never, members: [], mergeOrder: ['api'], claims: {} }, 'api');
    expect(body.split('\n')[0]!.length).toBeLessThan(140);
  });
});

describe('a campaign step ticket', () => {
  it('is titled "Step N of M: <step> (<campaign>)", not with the campaign summary', () => {
    const c = CampaignSchema.parse({
      id: 'MIG-1',
      title: longTitle,
      goal: 'g',
      repos: ['api'],
      invariants: [],
      doneChecks: [],
      steps: [
        { title: 'Add the generator', task: 'Add it.' },
        { title: 'Move the client', task: 'Move it.' },
      ],
    });
    const s = newCampaign(c);
    approve(s);
    const t = stepTicket(s, 0);
    expect(t.title).toBe('Step 1 of 2: Add the generator (MIG-1)');
    expect(t.description).toContain('campaign MIG-1');
    expect(t.description.split('\n')[0]!.length).toBeLessThan(260);
  });
});
