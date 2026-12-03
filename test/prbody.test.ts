import { describe, expect, it } from 'vitest';
import { PlanSchema } from '../src/plan/schema.js';
import { checklist, fileChanges, prTitle, renderPrBody, reviewAskedForChanges, statusNote, type RenderInput } from '../src/prset/render.js';
import { manifest, PLAN } from './helpers.js';

const PATCH = [
  'diff --git a/src/order.ts b/src/order.ts',
  'index 111..222 100644',
  '--- a/src/order.ts',
  '+++ b/src/order.ts',
  '@@ -1,2 +1,3 @@',
  '-export const total = 1;',
  '+export const totalCents = 100;',
  '+export const note = "x";',
  ' keep',
  'diff --git a/test/order.spec.ts b/test/order.spec.ts',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/test/order.spec.ts',
  '@@ -0,0 +1,2 @@',
  '+a',
  '+b',
  'diff --git a/old.txt b/old.txt',
  'deleted file mode 100644',
  '--- a/old.txt',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-gone',
  'diff --git a/logo.png b/logo.png',
  'Binary files a/logo.png and b/logo.png differ',
].join('\n');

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

describe('reading a patch', () => {
  it('lists the files with line counts and whether each is new, deleted or binary', () => {
    expect(fileChanges(PATCH)).toEqual([
      { path: 'src/order.ts', added: 2, removed: 1 },
      { path: 'test/order.spec.ts', added: 2, removed: 0, note: 'new' },
      { path: 'old.txt', added: 0, removed: 1, note: 'deleted' },
      { path: 'logo.png', added: 0, removed: 0, note: 'binary' },
    ]);
    expect(fileChanges('')).toEqual([]);
  });
});

describe('the PR title', () => {
  it('says in words whether it passed, without level jargon', () => {
    expect(prTitle(ticket, 'api', base)).toBe('[BUG-1] Order total is wrong (api) · passed');
    expect(prTitle(ticket, 'api', { ...base, gate: 'flagged' })).toContain('· needs review');
    expect(prTitle(ticket, 'api', { ...base, gate: 'fail' })).toContain('· failed');
  });
});

describe('the PR description', () => {
  const beforeFirstDetails = (body: string): string => body.slice(0, body.indexOf('<details>'));

  it('puts the answer first: kind and title, a plain summary, the result, what needs a look, then the table and the files', () => {
    const body = renderPrBody(input({ changes: { api: fileChanges(PATCH) } }), 'api');
    // the title, then the one-line verdict, then what this does
    const top3 = body.split('\n');
    expect(top3[0]).toBe('## ✅ Bug fix: Order total is wrong (BUG-1)');
    expect(top3[2]).toBe('✅ **Merge-ready.** Every check passed and nothing needs your eye.');
    expect(top3[4]).toMatch(/^The order total is wrong\./);
    expect(body).toContain('### Result');
    expect(body).toContain('- All checks passed.');
    expect(body).toContain('Reproduced on the running app before the fix; gone after it.');
    expect(body).toContain('2 of 2 hidden cases passed.');
    expect(body).toContain('- Reviewer: approved.');
    expect(body).toMatch(/### Needs your eye\n\nNothing outstanding\./);
    expect(body).toContain('**Changed 4 files** (+4 −2): `src/order.ts`, `test/order.spec.ts`, `old.txt`, `logo.png`.');
    // the order a reader meets things in
    const at = (s: string) => body.indexOf(s);
    expect(at('## ✅')).toBeLessThan(at('**Changed 4 files**'));
    expect(at('**Changed 4 files**')).toBeLessThan(at('### Result'));
    expect(at('### Result')).toBeLessThan(at('### Needs your eye'));
    // what must be read stays above the first fold; the table of checks is folded
    expect(at('### Needs your eye')).toBeLessThan(at('<details>'));
    expect(at('<details>')).toBeLessThan(at('<summary>How it was checked</summary>'));
    // everything else is folded, and still there
    expect(body).toContain("<summary>Reviewer's notes (approved)</summary>");
    expect(body).toContain('<summary>Files changed (4)</summary>');
    expect(body).toContain('- `test/order.spec.ts` +2 −0 (new)');
    expect(body).toContain('- `logo.png` (binary)');
    expect(body).toContain('<summary>Technical details (levels, check ids, raw flags, durations)</summary>');
    expect(body).toContain('Evidence level reached: L4');
    expect(body).toContain("<summary>Intent, root cause and the agent's own report</summary>");
  });

  it('keeps everything above the first fold short and free of check ids, level codes and reproduction grades', () => {
    const top = beforeFirstDetails(renderPrBody(input({ changes: { api: fileChanges(PATCH) } }), 'api'));
    // about 30 lines, plus the Evidence line and the numbered steps to check it by hand, which stay visible on purpose
    expect(top.split('\n').length).toBeLessThanOrEqual(36);
    expect(top).not.toMatch(/\bL[0-4]\b/);
    expect(top).not.toMatch(/\bR[0-2]\b/);
    expect(top).not.toMatch(/`[LRPM]\d?:[a-z-]+:/);
    expect(top).not.toContain('mermaid');
  });

  it('tags the kind of change in the title line', () => {
    const sec = { ...ticket, labels: ['factory', 'security-bump', 'advisory:GHSA-aaaa-bbbb-cccc'] } as RenderInput['ticket'];
    expect(renderPrBody(input({ ticket: sec }), 'api').split('\n')[0]).toBe('## ✅ Security fix: Order total is wrong (BUG-1)');
    const doc = { ...ticket, labels: ['playbook:primitive-map'] } as RenderInput['ticket'];
    expect(renderPrBody(input({ ticket: doc }), 'api').split('\n')[0]).toBe('## ✅ Documentation: Order total is wrong (BUG-1)');
  });

  it('puts the reasons it needs a person in "Needs your eye", in plain words, ranked and at most five, with the rest folded', () => {
    const flagged = {
      ...base,
      gate: 'flagged' as const,
      reasons: ['acceptance criteria the coder says cannot be tested: #1', 'evidence reached L1; the plan\'s target is L4', 'bug not reproduced (R0): nothing failed on the base', 'assertions-removed in api/a.spec.ts: 1 assertion gone', 'a journey saw an error', 'a mutation check could not run'],
      flags: [{ kind: 'assertions-removed', repo: 'api', file: 'a.spec.ts', detail: '1 assertion gone' }],
    };
    const review = { valid: true, review: { verdict: 'approve' as const, reliedOn: ['L4:check'], comments: [], fixable: [], followUps: ['api/items.py: publish() has the same bug.', 'api/items.py: publish() has the same bug.'] }, problems: [] };
    const body = renderPrBody(input({ evidence: flagged, review }), 'api');
    expect(body.split('\n')[0]).toContain('👀');
    const section = body.slice(body.indexOf('### Needs your eye'), body.indexOf('<details>', body.indexOf('### Needs your eye')));
    expect(section).toContain('Acceptance criteria the coder says cannot be tested: #1');
    expect(section).toContain('The checks only got as far as unit tests; the plan aimed for full stack');
    expect(section.match(/^- /gm)?.length).toBe(6); // five items and the "and N more" line
    expect(section).toContain('… and 1 more, listed under "Technical details".');
    expect(section).not.toContain('Nothing outstanding');
    expect(body).toContain('#### Everything that needs a look');
    // a follow-up noticed twice is listed once, and is not in "Needs your eye"
    expect(section).not.toContain('publish()');
    expect(body).toContain('<summary>Other things noticed (1)</summary>');
    expect(body).toContain('- api/items.py: publish() has the same bug.');
  });

  it('says so when verification failed, and when a review is not backed by passing evidence', () => {
    const failed = { ...base, gate: 'fail' as const };
    const review = { valid: false, review: { verdict: 'approve' as const, reliedOn: ['nope'], comments: [], fixable: [], followUps: [] }, problems: ['cites evidence that is missing or did not pass: nope'] };
    const body = renderPrBody(input({ evidence: failed, review }), 'api');
    expect(body.split('\n')[0]).toContain('❌');
    expect(body).toContain('- A check failed, so this is not ready.');
    expect(body).toContain('not backed by passing evidence');
    expect(body).toContain('- Reviewer: verdict not backed by passing evidence.');
  });

  it('keeps every review comment, in the folded notes, not only the first sentence of six', () => {
    const long = 'The fix is right. ' + 'Detail. '.repeat(80);
    const review = { valid: true, review: { verdict: 'approve' as const, reliedOn: ['L4:check'], comments: [long, 'b a', 'c', 'd', 'e', 'f', 'g', 'h'], fixable: [], followUps: [] }, problems: [] };
    const body = renderPrBody(input({ review }), 'api');
    expect(beforeFirstDetails(body)).not.toContain('Detail. Detail.');
    const notes = body.slice(body.indexOf("<summary>Reviewer's notes"));
    expect(notes).toContain('Detail. Detail.');
    expect(notes).toContain('- h');
    expect(notes).toContain('Rests on: `L4:check`');
  });

  describe('when the reviewer asked for changes', () => {
    const asked = (fixable: string[], valid = true) => ({
      valid,
      review: { verdict: 'request_changes' as const, reliedOn: ['L4:check'], comments: ['Part 1 of the ticket is not done.', 'The new test is missing.', 'Fine otherwise.'], fixable, followUps: [] },
      problems: valid ? [] : ['cites evidence that is missing or did not pass: nope'],
    });

    it('says so right under the summary, with the count, and names the gate and the verdict', () => {
      const body = renderPrBody(input({ review: asked(['change conftest', 'add a test', 'update the text']) }), 'api');
      const top = beforeFirstDetails(body);
      expect(top).toContain('⚠ **The reviewer asked for changes that were not applied.**');
      expect(top).toContain('3 requested fixes, none of which needs a decision from you');
      expect(top).toContain('3 review comments in all');
      expect(top).toContain('Gate: passed. Reviewer: asked for changes.');
      expect(top).toContain('- Reviewer: asked for changes (3 fixes not applied).');
      expect(top).toContain('- The reviewer asked for changes: read "Reviewer\'s notes" below.');
      // The gate itself is untouched: a passing gate stays a passing gate, and the PR is still a draft by the footer.
      expect(body).toContain('Opened by the factory as a draft.');
      expect(body).toContain('Requested fixes that were not applied (none needs a decision from you):');
    });

    it('says the gate word that is true when the gate flagged or failed', () => {
      expect(renderPrBody(input({ evidence: { ...base, gate: 'flagged' }, review: asked(['x']) }), 'api')).toContain('Gate: flagged (it needs your review). Reviewer: asked for changes.');
      expect(renderPrBody(input({ evidence: { ...base, gate: 'fail' }, review: asked(['x']) }), 'api')).toContain('Gate: failed. Reviewer: asked for changes.');
    });

    it('uses the singular for one request, and a different line when none of them can be applied without a decision', () => {
      expect(renderPrBody(input({ review: asked(['one thing']) }), 'api')).toContain('1 requested fix, which needs a decision from you, is listed');
      const none = renderPrBody(input({ review: asked([]) }), 'api');
      expect(none).toContain('⚠ **The reviewer asked for changes** that need your decision: 3 review comments');
      expect(none).not.toContain('that were not applied');
    });

    it("shows no warning for an approval, no review, or a verdict that is not backed by passing evidence", () => {
      const approved = renderPrBody(input(), 'api');
      expect(approved).not.toContain('⚠');
      expect(approved.split('\n')[0]).toBe('## ✅ Bug fix: Order total is wrong (BUG-1)');
      const missing = renderPrBody(input({ review: { valid: false, review: null, problems: ['no review'] } }), 'api');
      expect(missing).not.toContain('The reviewer asked for changes');
      expect(missing).toContain('- Reviewer: no usable review.');
      const unbacked = renderPrBody(input({ review: asked(['x'], false) }), 'api');
      expect(beforeFirstDetails(unbacked)).not.toContain('⚠');
      expect(unbacked).toContain('not backed by passing evidence');
    });

    it('gives the commit status a short note and leaves it blank for an approval', () => {
      expect(statusNote(asked(['a', 'b']))).toBe('the reviewer asked for changes (2 not applied)');
      expect(statusNote(asked([]))).toBe('the reviewer asked for changes');
      expect(statusNote(input().review)).toBeUndefined();
      expect(statusNote(asked(['a'], false))).toBeUndefined();
      expect(reviewAskedForChanges(asked(['a']))).toEqual({ unapplied: 1, comments: 3 });
    });
  });

  describe('the commit status text', () => {
    const flaggedBase = { ...base, gate: 'flagged' as const, reasons: ['sealed cases did NOT run (sealed case directory not found)', 'something else'], flags: [] };
    it('says how many things need a human look and the first, in at most 140 characters, for a flagged gate', () => {
      const text = statusNote(input().review, flaggedBase)!;
      expect(text.startsWith('Needs a human look (2): Hidden cases did NOT run')).toBe(true);
      expect(text.length).toBeLessThanOrEqual(140);
      expect(statusNote(input().review, { ...flaggedBase, reasons: ['x'.repeat(300)] })!.length).toBe(140);
    });
    it('is unchanged for a pass and a fail', () => {
      expect(statusNote(input().review, base)).toBeUndefined();
      expect(statusNote(input().review, { ...base, gate: 'fail' })).toBeUndefined();
    });
  });

  it('names the PR set only when there is more than one PR', () => {
    expect(renderPrBody(input(), 'api')).toContain('This is the only PR for BUG-1');
    expect(renderPrBody(input(), 'api')).not.toContain('Merge all or none');
    const two = input({ members: [member, { ...member, repo: 'web', number: 5 }], mergeOrder: ['api', 'web'] });
    const body = renderPrBody(two, 'web');
    expect(body).toMatch(/1\. api#4 .*\n2\. web#5 .*\(this PR\)/);
    expect(body).toContain('Merge all or none');
  });
});

describe('the plain checklist', () => {
  it('marks each thing checked, in words rather than level codes', () => {
    const c = checklist({ ...base, levels: base.levels.map((l) => (l.level === 'L2' ? { ...l, status: 'not_applicable' as const, checks: [] } : l)) });
    expect(c[0]).toBe('✅ The bug was reproduced on the running app before the fix, and is gone after it');
    expect(c).toContain('✅ Unit tests');
    expect(c).toContain('➖ Contracts between repos: does not apply to this change');
    expect(c).toContain('✅ 2 of 2 hidden cases pass');
    expect(c.join('\n')).not.toMatch(/\bL[0-4]\b/);
  });

  it('shows what failed and what did not run', () => {
    const c = checklist(manifest({ ticket: 'BUG-1', round: 0, plan, repos: [], pinned: {}, outDir: '' }, { failL1: true }));
    expect(c.join('\n')).toContain('❌ Unit tests: L1:api:unit');
    expect(c.join('\n')).toContain('➖ Hidden cases did not run');
    expect(c[0]).toBe('➖ No automatic reproduction of the problem');
  });
});
