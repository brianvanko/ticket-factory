import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeRunner } from '../src/agents/fake-runner.js';
import { initNextSteps } from '../src/init.js';
import { approveSealed, draftsWaiting, listSealed, rejectSealed, showSealed } from '../src/sealed/commands.js';
import { draftSealed, type BaseRun } from '../src/sealed/draft.js';
import { liveCaseFiles } from '../src/sealed/paths.js';
import { PLAN, makeWorld } from './helpers.js';

const BODY_MARK = 'CASE-BODY-MARK-77de';
const step = (path: string) => ({ target: 'api', path, expect: { status: 200, json: { 'order.total': 129.99 } } });
const entry = (slug: string) => ({ slug, why: `Checks ${slug}.`, case: { name: `${BODY_MARK} ${slug}`, steps: [step('/orders/1')] } });

/** A workspace with an `api` repo that has a level 4 stack and a live case of its own, then three drafts: one passes, one fails, one needs another repo. */
async function withDrafts() {
  const w = makeWorld();
  const ws = join(w.dir, 'ws');
  w.ctx.paths.workspace = ws;
  w.ctx.paths.sealed = join(ws, 'sealed', 'cases');
  w.ctx.paths.sealedProposed = join(ws, 'sealed', 'proposed');
  w.ctx.paths.journeys = join(ws, 'verification', 'journeys');
  w.ctx.paths.profiles = join(ws, 'verification', 'profiles');
  mkdirSync(w.ctx.paths.sealed, { recursive: true });
  delete w.ctx.serviceMap.repos.web!.stack;
  writeFileSync(join(w.ctx.paths.sealed, '001.json'), JSON.stringify({ name: 'live one', steps: [step('/live')] }));
  w.ctx.serviceMap.repos.api!.stack = { dockerfile: 'x', imageEnv: 'API_IMAGE', l3: { profile: 'api', journeys: 'l3-api' }, l4: { profile: 'full', journeys: 'l4' } } as never;
  const run: BaseRun = async (_c, _r, _s, dir) => ({ results: readdirSync(dir).sort().map((file) => ({ file, passed: file.includes('pass') })) });
  const cases = [entry('one-pass'), entry('two-fail'), { slug: 'three-web', why: 'Needs web.', case: { name: BODY_MARK, steps: [{ target: 'web', path: '/', expect: { status: 200 } }] } }];
  await draftSealed(w.ctx, new FakeRunner({ plan: PLAN, patches: {}, sealedDraft: { cases } }), 'api', { baseRun: run });
  return w;
}

describe('listing drafts', () => {
  it('gives counts and no case text', async () => {
    const w = await withDrafts();
    expect(listSealed(w.ctx)).toEqual([{ repo: 'api', live: 1, drafts: { total: 3, passes: 1, didNotPass: 1, didNotRun: 1 } }]);
    expect(JSON.stringify(listSealed(w.ctx, 'api'))).not.toContain(BODY_MARK);
    expect(draftsWaiting(w.ctx)).toEqual([{ repo: 'api', count: 3 }]);
    expect(() => listSealed(w.ctx, 'nope')).toThrow(/unknown repo/);
  });

  it('shows a repo with no drafts as zero, and reports no drafts waiting', () => {
    const w = makeWorld();
    w.ctx.paths.sealed = join(w.dir, 'none', 'cases');
    w.ctx.paths.sealedProposed = join(w.dir, 'none', 'proposed');
    expect(listSealed(w.ctx)).toEqual([]);
    expect(draftsWaiting(w.ctx)).toEqual([]);
  });
});

describe('reading drafts', () => {
  it('marks each case with what the base run said, and prints the cases for the owner', async () => {
    const w = await withDrafts();
    const text = showSealed(w.ctx, 'api');
    expect(text).toContain('===== 01 one-pass: passes on the current code');
    expect(text).toContain('===== 02 two-fail: did not pass on the current code [failed-on-base]');
    expect(text).toContain('===== 03 three-web: did not run [needs-other-repos]');
    expect(text).toContain(BODY_MARK);
    expect(() => showSealed(w.ctx, 'web')).toThrow(/no drafts for web/);
  });
});

describe('approving drafts', () => {
  it('moves a passing draft to the live folder, keeps the rest and records who and when without the case text', async () => {
    const w = await withDrafts();
    const r = approveSealed(w.ctx, 'api', { cases: ['1'], who: 'tester', now: () => new Date('2026-12-02T12:00:00Z') });
    expect(r.moved).toEqual([{ id: '01', file: '01-one-pass.json', base: 'passes', forced: false }]);
    expect(liveCaseFiles(w.ctx.paths.sealed)).toEqual(['001.json', '01-one-pass.json']);
    expect(existsSync(join(w.ctx.paths.sealedProposed, 'api', '01-one-pass.json'))).toBe(false);
    expect(listSealed(w.ctx, 'api')[0]).toEqual({ repo: 'api', live: 2, drafts: { total: 2, passes: 0, didNotPass: 1, didNotRun: 1 } });
    const log = readFileSync(join(w.ctx.paths.workspace, 'sealed', 'approvals.jsonl'), 'utf8').trim().split('\n');
    expect(log).toHaveLength(1);
    expect(JSON.parse(log[0]!)).toEqual({ at: '2026-12-02T12:00:00.000Z', by: 'tester', repo: 'api', file: '01-one-pass.json', base: 'passes', forced: false });
    expect(log[0]).not.toContain(BODY_MARK);
    // The index now lists only what is left.
    expect(readFileSync(join(w.ctx.paths.sealedProposed, 'api', 'INDEX.md'), 'utf8')).not.toContain('01 one-pass');
  });

  it('keeps a draft that did not pass out of approve unless the owner forces it', async () => {
    const w = await withDrafts();
    const refused = approveSealed(w.ctx, 'api', { cases: ['02'], who: 't' });
    expect(refused.moved).toEqual([]);
    expect(refused.refused[0]).toMatchObject({ id: '02' });
    expect(refused.refused[0]!.reason).toMatch(/--force/);
    expect(liveCaseFiles(w.ctx.paths.sealed)).toEqual(['001.json']);
    const forced = approveSealed(w.ctx, 'api', { cases: ['02'], force: true, who: 't' });
    expect(forced.moved).toEqual([{ id: '02', file: '02-two-fail.json', base: 'did-not-pass', forced: true }]);
    const last = readFileSync(join(w.ctx.paths.workspace, 'sealed', 'approvals.jsonl'), 'utf8').trim().split('\n').pop()!;
    expect(JSON.parse(last)).toMatchObject({ file: '02-two-fail.json', base: 'did-not-pass', forced: true });
  });

  it('approves every draft with no --case, apart from the ones that did not pass', async () => {
    const w = await withDrafts();
    const r = approveSealed(w.ctx, 'api', { who: 't' });
    expect(r.moved.map((m) => m.id)).toEqual(['01', '03']);
    expect(r.refused.map((x) => x.id)).toEqual(['02']);
  });

  it('refuses to overwrite a live case of the same name and leaves the draft where it is', async () => {
    const w = await withDrafts();
    writeFileSync(join(w.ctx.paths.sealed, '01-one-pass.json'), '{"name":"already live","steps":[]}');
    const r = approveSealed(w.ctx, 'api', { cases: ['01'], who: 't' });
    expect(r.moved).toEqual([]);
    expect(r.refused[0]!.reason).toMatch(/already exists; nothing was overwritten/);
    expect(readFileSync(join(w.ctx.paths.sealed, '01-one-pass.json'), 'utf8')).toBe('{"name":"already live","steps":[]}');
    expect(existsSync(join(w.ctx.paths.sealedProposed, 'api', '01-one-pass.json'))).toBe(true);
  });

  it('removes the quarantine folder when the last draft is approved, and rejects an unknown number or a missing repo', async () => {
    const w = await withDrafts();
    approveSealed(w.ctx, 'api', { force: true, who: 't' });
    expect(existsSync(join(w.ctx.paths.sealedProposed, 'api'))).toBe(false);
    expect(draftsWaiting(w.ctx)).toEqual([]);
    const w2 = await withDrafts();
    expect(() => approveSealed(w2.ctx, 'api', { cases: ['09'] })).toThrow(/no draft numbered 09/);
    expect(() => approveSealed(w2.ctx, 'web')).toThrow(/no drafts for web/);
  });

  it('will not approve when the live folder and the quarantine overlap', async () => {
    const w = await withDrafts();
    w.ctx.paths.sealed = w.ctx.paths.sealedProposed;
    expect(() => approveSealed(w.ctx, 'api', { cases: ['01'] })).toThrow(/overlap/);
  });
});

describe('setup tells the owner about drafting and never starts it', () => {
  it('names the discover command in the next steps of factory init', () => {
    const text = initNextSteps('/w', 'my-app');
    expect(text).toContain('`factory discover my-app` to draft hidden cases for you to review');
    expect(text).toContain('Nothing runs until you approve them.');
    expect(initNextSteps('/w')).toContain('factory discover <repo>');
  });
});

describe('rejecting drafts', () => {
  it('deletes the chosen drafts and the folder when none are left, and never touches a live case', async () => {
    const w = await withDrafts();
    expect(rejectSealed(w.ctx, 'api', { cases: ['2,03'] }).removed).toEqual(['02', '03']);
    expect(readdirSync(join(w.ctx.paths.sealedProposed, 'api')).sort()).toEqual(['01-one-pass.json', 'INDEX.md', 'drafts.json']);
    expect(rejectSealed(w.ctx, 'api').removed).toEqual(['01']);
    expect(existsSync(join(w.ctx.paths.sealedProposed, 'api'))).toBe(false);
    expect(liveCaseFiles(w.ctx.paths.sealed)).toEqual(['001.json']);
  });
});
