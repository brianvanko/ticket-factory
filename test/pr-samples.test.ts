import { describe, expect, it } from 'vitest';
import { PlanSchema } from '../src/plan/schema.js';
import { fileChanges, renderPrBody, type RenderInput } from '../src/prset/render.js';
import type { Advisory } from '../src/security/scan.js';
import type { Check, EvidenceManifest, LevelResult } from '../src/verify/evidence.js';
import { manifest, PLAN } from './helpers.js';

/**
 * The top of a pull request for three real shapes of change: a security bump (a real security-bump PR), a bug fix on a stack with no
 * hidden cases yet (a small-service PR) and a small documentation change. Each must read plainly in about 30 lines. Set PRINT_PR_SAMPLES=1
 * to print them.
 */

const top = (body: string): string => body.slice(0, body.indexOf('<details>')).trimEnd();
const check = (id: string, passed = true): Check => ({ id, command: 'true', exitCode: passed ? 0 : 1, passed, durationMs: 1 });
const approve = (comments: string[]): RenderInput['review'] => ({ valid: true, review: { verdict: 'approve', reliedOn: ['L4:stack:journeys'], comments, fixable: [], followUps: ['dashboard/package.json still pins eslint-config-next at 16.1.6 while next is at 16.4.6.'] }, problems: [] });
const adv = (id: string, severity = 'high'): Advisory => ({ id, package: 'next', severity, title: 't' });
const member = (repo: string, number: number, branch: string) => ({ repo, number, branch, headSha: 'c'.repeat(40) });

function print(title: string, text: string): void {
  if (process.env.PRINT_PR_SAMPLES) console.log(`\n===== ${title} =====\n${text}\n`);
}

describe('the top of a pull request, for three real shapes', () => {
  it('a security bump: what it fixed, none added, what remains elsewhere, and the one thing to check', () => {
    const plan = PlanSchema.parse({ ...PLAN, kind: 'chore', summary: 'Security bump of next in my-app/dashboard from 16.1.6 to 16.4.6 (same major; the scanner\'s reported fixed version for all 4 critical advisories). Only the manifest and the lock file change.' });
    const ticket = { id: 'PROJ-33', title: 'Security bump: next 16.1.6 to 16.4.6 in the dashboard', description: 'd', kind: 'chore', labels: ['factory', 'security-bump', 'advisory:GHSA-1', 'advisory:GHSA-2', 'advisory:GHSA-3', 'advisory:GHSA-4'] } as unknown as RenderInput['ticket'];
    const e0 = manifest({ ticket: 'PROJ-33', round: 0, plan, repos: [{ name: 'my-app', baseSha: 'a', headSha: 'b' }], pinned: {}, outDir: '' });
    const levels: LevelResult[] = [
      { level: 'L0', status: 'passed', checks: [check('L0:my-app:static')] },
      { level: 'L1', status: 'passed', checks: [check('L1:my-app:unit'), check('P1:my-app:postgres')] },
      { level: 'L2', status: 'not_applicable', checks: [] },
      { level: 'L3', status: 'passed', checks: [check('L3:my-app:journeys')] },
      { level: 'L4', status: 'passed', checks: [check('L4:stack:journeys')] },
    ];
    const evidence: EvidenceManifest = {
      ...e0,
      levels,
      repro: { grade: 'R0', failedOnBase: null, passedOnCandidate: null, detail: 'no repro' },
      sealed: { status: 'passed', total: 8, passed: 8, failedCases: [] },
      gate: 'flagged',
      // Exactly what the plane writes: the flag's own text is also one of the gate's reasons.
      reasons: ['browser-errors-seen: L4:stack:journeys: 3 passing journey(s) (002-dashboard-login, 003-widget-detail, 004-widgets-list) saw in the browser: HTTP 404 / | console error: Failed to load resource: the server responded with a status of 404 (Not Found) (not compared with the base: these journeys were not run on the base commits)'],
      flags: [{ kind: 'browser-errors-seen', repo: 'my-app', detail: 'L4:stack:journeys: 3 passing journey(s) (002-dashboard-login, 003-widget-detail, 004-widgets-list) saw in the browser: HTTP 404 / | console error: Failed to load resource: the server responded with a status of 404 (Not Found) (not compared with the base: these journeys were not run on the base commits)' }],
      security: {
        repos: [
          {
            repo: 'my-app',
            before: Array.from({ length: 249 }, (_, i) => adv(`B${i}`)),
            after: Array.from({ length: 197 }, (_, i) => adv(`B${i + 52}`)),
            diff: { fixed: [adv('GHSA-1', 'critical'), adv('GHSA-2', 'critical'), adv('GHSA-3', 'critical'), adv('GHSA-4', 'critical'), ...Array.from({ length: 48 }, (_, i) => adv(`F${i}`))], introduced: [], remaining: Array.from({ length: 197 }, (_, i) => adv(`B${i + 52}`)) },
          },
        ],
      },
    };
    const body = renderPrBody(
      { ticket, plan, evidence, review: approve(['The scanner diff shows all 4 critical advisories fixed.']), members: [member('my-app', 31, 'factory/flagged/PROJ-33')], mergeOrder: ['my-app'], claims: {}, changes: { 'my-app': fileChanges('diff --git a/dashboard/package-lock.json b/dashboard/package-lock.json\n+x\n-y\ndiff --git a/dashboard/package.json b/dashboard/package.json\n+x\n-y\n') } },
      'my-app',
    );
    print('security bump (a real security-bump PR shape)', top(body));
    const t = top(body);
    expect(t.split('\n').length).toBeLessThanOrEqual(34);
    expect(t).toContain('Fixes 52 known vulnerabilities (4 critical), adds 0 new. 197 remain elsewhere; this ticket targeted 4 and fixed 4.');
    expect(t).toContain('Passing journeys saw browser errors');
    expect(t).not.toMatch(/GHSA|PYSEC|\bL[0-4]\b|\bR[0-2]\b/);
  });

  it('a UI bug fix on a stack with no hidden cases yet: reproduced on the running app, with what is missing said plainly', () => {
    const plan = PlanSchema.parse({ ...PLAN, summary: 'A quote accepted more than 999 of one item when the same sku was sent on two lines. The merged total is now checked and refused with invalid_items.' });
    const ticket = { id: 'PROJ-4', title: 'A quote accepts more than 999 of one item when the same sku is sent on two lines', description: 'd', kind: 'bug', labels: ['factory'] } as unknown as RenderInput['ticket'];
    const e0 = manifest({ ticket: 'PROJ-4', round: 0, plan, repos: [{ name: 'pricing-svc', baseSha: 'a', headSha: 'b' }], pinned: {}, outDir: '' });
    const levels: LevelResult[] = [
      { level: 'L0', status: 'passed', checks: [check('L0:pricing-svc:static')] },
      { level: 'L1', status: 'passed', checks: [check('L1:pricing-svc:unit')] },
      { level: 'L2', status: 'not_run', checks: [], note: 'no contract is defined between the changed repos' },
      { level: 'L3', status: 'passed', checks: [check('L3:pricing-svc:journeys')] },
      { level: 'L4', status: 'passed', checks: [check('L4:stack:journeys')] },
    ];
    const evidence: EvidenceManifest = {
      ...e0,
      levels,
      sealed: { status: 'did_not_run', total: 0, passed: 0, failedCases: [], reason: 'sealed case directory not found' },
      gate: 'flagged',
      reasons: ['sealed cases did NOT run (sealed case directory not found)', "evidence reached L1; the plan's target is L4"],
      flags: [],
      browser: { expectedIgnored: 14 },
    };
    const body = renderPrBody(
      { ticket, plan, evidence, review: approve(['The fix checks the merged total and names the sku.']), members: [member('pricing-svc', 1, 'factory/flagged/PROJ-4')], mergeOrder: ['pricing-svc'], claims: {}, changes: { 'pricing-svc': fileChanges('diff --git a/src/pricing.ts b/src/pricing.ts\n+x\n-y\ndiff --git a/src/pricing.test.ts b/src/pricing.test.ts\nnew file mode 100644\n+a\n') } },
      'pricing-svc',
    );
    print('UI bug fix (small-service PR shape)', top(body));
    const t = top(body);
    expect(t.split('\n').length).toBeLessThanOrEqual(34);
    expect(t).toContain('Reproduced on the running app before the fix; gone after it.');
    expect(t).toContain('Hidden cases did NOT run (sealed case directory not found)');
    expect(t).toContain('The checks only got as far as unit tests; the plan aimed for full stack');
    // the table of checks is folded now, so this fact is in the body and no longer in the top
    expect(body).toContain('| ➖ | Browser errors | expected, ignored: 14 |');
    expect(t).not.toMatch(/`[LRPM]\d?:/);
  });

  it('a small documentation change', () => {
    const plan = PlanSchema.parse({ ...PLAN, kind: 'chore', summary: 'Documents the web app as primitives: cart, checkout and orders, authentication, admin inventory and the service clients, each with its invariants.' });
    const ticket = { id: 'PROJ-5', title: 'Document the web app: a primitive map with invariants', description: 'd', kind: 'chore', labels: ['factory', 'playbook:primitive-map'] } as unknown as RenderInput['ticket'];
    const e0 = manifest({ ticket: 'PROJ-5', round: 0, plan, repos: [{ name: 'demo-web-app', baseSha: 'a', headSha: 'b' }], pinned: {}, outDir: '' });
    const levels: LevelResult[] = [
      { level: 'L0', status: 'passed', checks: [check('L0:demo-web-app:static')] },
      { level: 'L1', status: 'passed', checks: [check('L1:demo-web-app:unit')] },
      { level: 'L2', status: 'not_applicable', checks: [] },
      { level: 'L3', status: 'not_applicable', checks: [] },
      { level: 'L4', status: 'not_applicable', checks: [] },
    ];
    const evidence: EvidenceManifest = { ...e0, levels, repro: { grade: 'R0', failedOnBase: null, passedOnCandidate: null, detail: 'n/a' }, sealed: { status: 'passed', total: 0, passed: 0, failedCases: [], notApplicable: true }, gate: 'pass', reasons: [], flags: [] };
    const body = renderPrBody(
      { ticket, plan, evidence, review: approve(['Every file the pages cite exists.']), members: [member('demo-web-app', 2, 'factory/PROJ-5')], mergeOrder: ['demo-web-app'], claims: {}, changes: { 'demo-web-app': fileChanges('diff --git a/docs/primitives/cart.md b/docs/primitives/cart.md\nnew file mode 100644\n+a\ndiff --git a/docs/primitives/primitives.yaml b/docs/primitives/primitives.yaml\nnew file mode 100644\n+a\n') } },
      'demo-web-app',
    );
    print('documentation change', top(body));
    const t = top(body);
    expect(t.split('\n').length).toBeLessThanOrEqual(30);
    expect(t.split('\n')[0]).toBe('## ✅ Documentation: Document the web app: a primitive map with invariants (PROJ-5)');
    expect(t).toMatch(/### Needs your eye\n\nNothing outstanding\./);
    expect(t).not.toContain('Hidden cases');
  });
});
