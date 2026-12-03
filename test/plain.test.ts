import { describe, expect, it } from 'vitest';
import { PlanSchema } from '../src/plan/schema.js';
import { attention, flaggedStatusText, kindTag, plainCheckId, plainFlag, plainText, resultLines } from '../src/prset/plain.js';
import { renderPrBody, type RenderInput } from '../src/prset/render.js';
import type { Advisory } from '../src/security/scan.js';
import type { EvidenceManifest } from '../src/verify/evidence.js';
import { manifest, PLAN } from './helpers.js';

const plan = PlanSchema.parse({ ...PLAN, summary: 'Raises next in the dashboard. Only the manifest and lock file change.' });
const base = manifest({ ticket: 'PROJ-33', round: 0, plan, repos: [{ name: 'my-app', baseSha: 'a', headSha: 'b' }], pinned: {}, outDir: '' });
const ticket = (labels: string[] = []) => ({ id: 'PROJ-33', title: 'Security bump: next 16.1.6 to 16.4.6', description: 'd', kind: 'chore', labels }) as unknown as RenderInput['ticket'];
const approve = { valid: true, review: { verdict: 'approve' as const, reliedOn: ['L4:check'], comments: ['ok'], fixable: [], followUps: [] }, problems: [] };
const adv = (id: string, severity = 'high'): Advisory => ({ id, package: 'next', severity, title: 't' });

const bumpEvidence = (over: Partial<EvidenceManifest> = {}): EvidenceManifest => ({
  ...base,
  security: {
    repos: [
      {
        repo: 'my-app',
        before: Array.from({ length: 249 }, (_, i) => adv(`B${i}`)),
        after: Array.from({ length: 197 }, (_, i) => adv(`B${i + 52}`)),
        diff: { fixed: [adv('GHSA-1', 'critical'), adv('GHSA-2', 'critical'), adv('GHSA-3'), adv('GHSA-4')], introduced: [], remaining: Array.from({ length: 197 }, (_, i) => adv(`B${i + 52}`)) },
      },
    ],
  },
  ...over,
});

describe('plain words for the machine\'s phrases', () => {
  it('turns check ids, levels and reproduction grades into words', () => {
    expect(plainCheckId('L4:stack:journeys')).toBe('browser journeys');
    expect(plainCheckId('P1:api:postgres')).toBe('real-Postgres tests');
    expect(plainCheckId('something-else')).toBe('something-else');
    expect(plainText("bug not reproduced (R0): nothing failed")).toBe('bug not reproduced: nothing failed');
    expect(plainText("evidence reached L1; the plan's target is L4")).toBe('the checks only got as far as unit tests; the plan aimed for full stack');
    expect(plainText('L3:my-app:journeys saw errors')).toBe('browser journeys saw errors');
    expect(plainText('mail ada@example.test now')).not.toContain('ada@example.test');
  });

  it('tags the kind of change', () => {
    expect(kindTag(ticket(['factory', 'security-bump']), plan)).toBe('Security fix');
    expect(kindTag(ticket(['playbook:primitive-map']), plan)).toBe('Documentation');
    expect(kindTag(ticket(['playbook:migration']), plan)).toBe('Migration');
    expect(kindTag(ticket(), PlanSchema.parse({ ...PLAN, kind: 'feature' }))).toBe('Feature');
    expect(kindTag(ticket(), PlanSchema.parse({ ...PLAN, kind: 'bug' }))).toBe('Bug fix');
  });

  it('says a browser error flag in one sentence, and whether it was compared with the base', () => {
    const f = { kind: 'browser-errors-seen', repo: 'my-app', detail: 'L4:stack:journeys: 3 passing journey(s) (a, b, c) saw in the browser: HTTP 404 / | console error: Failed to load resource (not compared with the base: these journeys were not run on the base commits)' };
    const text = plainFlag(f);
    expect(text).toContain('Passing journeys saw browser errors (HTTP 404 / | console error: Failed to load resource).');
    expect(text).toContain('not compared with the base commits, so it is not known whether they are new');
    expect(text).not.toContain('L4:stack');
  });
});

describe('a security bump in plain words', () => {
  it('leads with what was fixed, how many are critical, none added, and what the ticket targeted', () => {
    const lines = resultLines(bumpEvidence(), approve, plan, ticket(['factory', 'security-bump', 'advisory:GHSA-1', 'advisory:GHSA-2', 'advisory:GHSA-3', 'advisory:GHSA-4']));
    expect(lines).toContain('Fixes 4 known vulnerabilities (2 critical), adds 0 new. 197 remain elsewhere; this ticket targeted 4 and fixed 4.');
    expect(lines.length).toBeLessThanOrEqual(6);
    expect(lines.join('\n')).not.toMatch(/GHSA-\d/);
  });

  it('says a part that could not be scanned', () => {
    const e = bumpEvidence();
    e.security!.repos[0]!.notScanned = ['mcp (node): timed out'];
    expect(resultLines(e, approve, plan, ticket()).join('\n')).toContain('1 part of the repo could not be scanned.');
  });

  it('puts a pass in the top of the PR with no list of advisory ids and nothing flagged for the leftovers', () => {
    const body = renderPrBody(
      { ticket: ticket(['factory', 'security-bump', 'advisory:GHSA-1']), plan, evidence: bumpEvidence(), review: approve, members: [{ repo: 'my-app', number: 31, branch: 'factory/PROJ-33', headSha: 'c'.repeat(40) }], mergeOrder: ['my-app'], claims: {} },
      'my-app',
    );
    expect(body.split('\n')[0]).toBe('## ✅ Security fix: Security bump: next 16.1.6 to 16.4.6 (PROJ-33)');
    expect(body.slice(0, body.indexOf('<details>'))).toContain('Fixes 4 known vulnerabilities (2 critical), adds 0 new.');
    expect(body).toMatch(/### Needs your eye\n\nNothing outstanding\./);
  });
});

describe('what needs a human look', () => {
  const flagged = (over: Partial<EvidenceManifest>): EvidenceManifest => ({ ...base, gate: 'flagged', ...over });

  it('ranks the reviewer\'s objection first, then the plane\'s reasons, then the flags, without repeating a flag as a reason', () => {
    const review = { valid: true, review: { verdict: 'request_changes' as const, reliedOn: ['L4:check'], comments: ['x'], fixable: [], followUps: [] }, problems: [] };
    const flag = { kind: 'mutation-survivors', repo: 'api', detail: '2 of 10 breakages survived' };
    const items = attention(flagged({ reasons: ['sealed cases did NOT run (not found)', `${flag.kind}: ${flag.detail}`], flags: [flag] }), review);
    expect(items[0]).toContain('The reviewer asked for changes');
    expect(items[1]).toBe('Hidden cases did NOT run (not found)');
    expect(items.filter((x) => x.includes('breakages survived')).length).toBe(1);
  });

  it('writes the commit status text: how many, the first, 140 characters at most', () => {
    const e = flagged({ reasons: ['sealed cases did NOT run (sealed case directory not found)', 'evidence reached L1; the plan\'s target is L4'] });
    const text = flaggedStatusText(e, approve);
    expect(text).toBe('Needs a human look (2): Hidden cases did NOT run (sealed case directory not found)');
    expect(flaggedStatusText(flagged({ reasons: [], flags: [] }), approve)).toBe('Needs a human look; see the PR body');
    expect(flaggedStatusText(flagged({ reasons: ['y'.repeat(400)] }), approve).length).toBe(140);
  });
});
