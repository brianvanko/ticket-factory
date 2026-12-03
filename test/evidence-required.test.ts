import { describe, expect, it } from 'vitest';
import { PlanSchema } from '../src/plan/schema.js';
import { evidenceBlock, isUiChange, journeyNames } from '../src/prset/evidence-readout.js';
import type { EvidenceLinks } from '../src/prset/evidence-section.js';
import { renderPrBody, type RenderInput } from '../src/prset/render.js';
import type { EvidenceManifest } from '../src/verify/evidence.js';
import { manifest, PLAN } from './helpers.js';

const plan = (extra: Record<string, unknown> = {}) => PlanSchema.parse({ ...PLAN, ...extra });
const ticket = (over: Record<string, unknown> = {}) => ({ id: 'T-1', title: 'Change the thing', description: 'd', kind: 'feature', labels: [], ...over }) as unknown as RenderInput['ticket'];
const check = (id: string, passed = true) => ({ id, command: 'true', exitCode: passed ? 0 : 1, passed, durationMs: 1 });
const base = manifest({ ticket: 'T-1', round: 0, plan: plan(), repos: [{ name: 'api', baseSha: 'a'.repeat(12), headSha: 'b'.repeat(12) }], pinned: {}, outDir: '' });
const withJourneys: EvidenceManifest = { ...base, levels: [{ level: 'L1', status: 'passed', checks: [check('L1:api:unit')] }, { level: 'L4', status: 'passed', checks: [check('L4:stack:journeys')] }] };
const noJourneys: EvidenceManifest = { ...base, reasons: ["evidence reached L1; the plan's target is L4"], levels: [{ level: 'L1', status: 'passed', checks: [check('L1:api:unit')] }, { level: 'L4', status: 'not_run', checks: [], note: 'stack not started' }] };

const links = (files: { path: string; kind: 'gif' | 'shot' | 'video' | 'index' }[]): EvidenceLinks => ({
  sha: 'e'.repeat(40),
  folder: 'factory-evidence/T-1',
  notes: [],
  files: files.map((f) => ({ ...f, url: `https://h/${f.path}` })),
});
const SHOT = { path: 'factory-evidence/T-1/screenshots/001-home-01-open.jpg', kind: 'shot' as const };
const GIF = { path: 'factory-evidence/T-1/gifs/001-home.gif', kind: 'gif' as const };
const VIDEO = { path: 'factory-evidence/T-1/videos/001-home.mp4', kind: 'video' as const };
const UI_FILES = [{ path: 'apps/web/src/components/Card.tsx', added: 10, removed: 1 }];
const API_FILES = [{ path: 'src/orders.ts', added: 4, removed: 1 }];

const input = (o: Partial<RenderInput> = {}): RenderInput => ({
  ticket: ticket(),
  plan: plan(),
  evidence: withJourneys,
  review: { valid: true, review: { verdict: 'approve', reliedOn: ['L4:check'], comments: [], fixable: [], followUps: [] }, problems: [] },
  members: [{ repo: 'api', number: 4, branch: 'factory/T-1', headSha: 'c'.repeat(40) }],
  mergeOrder: ['api'],
  claims: {},
  ...o,
});
const evidenceSection = (body: string): string => body.slice(body.indexOf('### Evidence'), body.indexOf('### How to check it yourself'));
const needsEye = (body: string): string => body.slice(body.indexOf('### Needs your eye'), body.indexOf('<details>', body.indexOf('### Needs your eye')));

describe('which changes a person can see', () => {
  it('knows a UI change by the ticket, the design comparison, or the files it touches', () => {
    expect(isUiChange(ticket({ labels: ['ui'] }), base, API_FILES)).toBe(true);
    expect(isUiChange(ticket(), { ...base, visual: { status: 'passed', cases: [] } as never }, API_FILES)).toBe(true);
    expect(isUiChange(ticket(), base, UI_FILES)).toBe(true);
    expect(isUiChange(ticket(), base, [{ path: 'web/styles/app.scss', added: 1, removed: 0 }])).toBe(true);
    expect(isUiChange(ticket(), base, [{ path: 'src/pages/home.ts', added: 1, removed: 0 }])).toBe(true);
    expect(isUiChange(ticket(), base, API_FILES)).toBe(false);
    expect(isUiChange(ticket(), base, API_FILES, true)).toBe(true);
  });
});

describe('a change a person can see', () => {
  it('shows the screenshot and the GIF or video of the changed screen, with no flag', () => {
    const body = renderPrBody(input({ changes: { api: UI_FILES }, evidenceFolder: { api: links([SHOT, GIF, VIDEO]) } }), 'api');
    expect(evidenceSection(body)).toContain('<img src="https://h/factory-evidence/T-1/gifs/001-home.gif"');
    expect(evidenceSection(body)).toContain('[▶ video](https://h/factory-evidence/T-1/videos/001-home.mp4)');
    expect(needsEye(body)).not.toContain('no screenshot or video');
  });

  it('says "none captured, and why" and flags it when no journey ran', () => {
    const body = renderPrBody(input({ evidence: noJourneys, changes: { api: UI_FILES } }), 'api');
    expect(evidenceSection(body)).toContain('Evidence: none captured, and why: no browser journey ran for this change');
    expect(evidenceSection(body)).toContain('the checks only got as far as unit tests');
    expect(needsEye(body)).toContain('- no screenshot or video of the changed screen');
  });

  it('says why when journeys ran but no pictures were published', () => {
    const body = renderPrBody(input({ changes: { api: UI_FILES } }), 'api');
    expect(evidenceSection(body)).toContain('Evidence: none captured, and why: the browser journeys ran, but no pictures were published for this PR');
    expect(needsEye(body)).toContain('no screenshot or video of the changed screen');
  });

  it('flags a screenshot without a recording, and a recording without a screenshot', () => {
    const shotOnly = renderPrBody(input({ changes: { api: UI_FILES }, evidenceFolder: { api: links([SHOT]) } }), 'api');
    expect(evidenceSection(shotOnly)).toContain('No GIF or video of the changed screen was captured');
    expect(needsEye(shotOnly)).toContain('no screenshot or video of the changed screen');
    const gifOnly = renderPrBody(input({ changes: { api: UI_FILES }, evidenceFolder: { api: links([GIF]) } }), 'api');
    expect(evidenceSection(gifOnly)).toContain('No screenshot of the changed screen was captured');
    expect(needsEye(gifOnly)).toContain('no screenshot or video of the changed screen');
  });

  it('counts a ui label as a visible change even when no file looks like one', () => {
    const body = renderPrBody(input({ ticket: ticket({ labels: ['ui'] }), changes: { api: API_FILES } }), 'api');
    expect(needsEye(body)).toContain('no screenshot or video of the changed screen');
  });
});

describe('a change nobody can see in a browser', () => {
  it('shows the failing-before, passing-after summary for a bug fixed by new tests', () => {
    const ev: EvidenceManifest = { ...withJourneys, repro: { grade: 'R1', failedOnBase: true, passedOnCandidate: true, detail: 'x' } };
    const body = renderPrBody(input({ plan: plan({ kind: 'bug' }), evidence: ev, changes: { api: API_FILES } }), 'api');
    expect(evidenceSection(body)).toContain('Before and after: the new tests fail on the base commit and pass on this branch (2 of 2 check levels passed');
    expect(needsEye(body)).not.toContain('no screenshot');
  });

  it('shows the checks headline counts for a feature, and never claims a picture it does not have', () => {
    const body = renderPrBody(input({ plan: plan({ kind: 'feature' }), changes: { api: API_FILES } }), 'api');
    const sec = evidenceSection(body);
    expect(sec).toContain('2 of 2 check levels passed; 2 of 2 hidden cases passed. Nothing in this change is visible in a browser.');
    expect(sec).not.toContain('<img');
    expect(sec).not.toContain('none captured');
  });

  it('says there is no visible change for a documentation-only change', () => {
    const body = renderPrBody(input({ plan: plan({ kind: 'chore' }), changes: { api: [{ path: 'docs/guide.md', added: 3, removed: 0 }, { path: 'README.md', added: 1, removed: 0 }] } }), 'api');
    expect(evidenceSection(body)).toContain('No visible change: this change only touches documentation.');
  });

  it('shows the pictures it has, and flags nothing, for a change that is not visible', () => {
    const body = renderPrBody(input({ changes: { api: API_FILES }, evidenceFolder: { api: links([SHOT, GIF]) } }), 'api');
    expect(evidenceSection(body)).toContain('<img src="https://h/factory-evidence/T-1/gifs/001-home.gif"');
    expect(needsEye(body)).not.toContain('no screenshot');
  });
});

describe('the Evidence heading', () => {
  it('is always there and always followed by a plain line, whatever the change', () => {
    const cases: Partial<RenderInput>[] = [{}, { changes: { api: UI_FILES } }, { changes: { api: API_FILES } }, { evidence: noJourneys, changes: { api: UI_FILES } }, { plan: plan({ kind: 'bug' }) }];
    for (const c of cases) {
      const body = renderPrBody(input(c), 'api');
      const sec = evidenceSection(body).replace(/^### Evidence[^\n]*\n/, '').trim();
      expect(body).toContain('### Evidence');
      expect(sec.length).toBeGreaterThan(20);
    }
  });

  it('names the journeys whose GIFs are in the PR, for the steps to check it yourself', () => {
    expect(journeyNames(links([GIF, SHOT]))).toEqual(['home']);
    expect(journeyNames(undefined)).toEqual([]);
    const body = renderPrBody(input({ evidenceFolder: { api: links([GIF, SHOT]) } }), 'api');
    expect(body).toContain('Journeys that ran in a browser against a throwaway stack and passed: home.');
  });

  it('is built from the manifest only: a block with no media and nothing to say still says what it is', () => {
    const block = evidenceBlock({ ticket: ticket(), plan: plan(), evidence: base, changes: API_FILES });
    expect(block.flag).toBeNull();
    expect(block.lines.join('\n')).toMatch(/check levels passed/);
  });
});
