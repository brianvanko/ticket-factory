import { describe, expect, it } from 'vitest';
import { MAX_FIXES, pickCandidate, repairNote, reviewFeedback, type Candidate } from '../src/review/repair.js';
import { runTicket } from '../src/orchestrator.js';
import { FakeVerifier, makeWorld, patchFor, sh, writeFiles } from './helpers.js';

const ask = (...fixable: string[]) => ({ verdict: 'request_changes', reliedOn: 'all', comments: ['The change is nearly right.'], fixable, followUps: [] });
const approve = { verdict: 'approve', reliedOn: 'all', comments: ['Fixes the cause.'], followUps: [] };
const branchSha = (repo: string) => sh(repo, 'git', ['rev-parse', 'refs/heads/factory/BUG-1']).trim();

/** Two rounds of patches per repo, so a fix round produces a different commit from the first. */
function twoRounds() {
  const world = makeWorld();
  const api1 = patchFor(world.repos.api, (d) => writeFiles(d, { 'src/order.ts': 'export const totalCents = 12999;\nexport const reviewed = true;\n' }));
  const web1 = patchFor(world.repos.web, (d) => writeFiles(d, { 'src/page.ts': 'export const show = (o: any) => o.totalCents / 100;\nexport const reviewed = true;\n' }));
  const patches = { api: [world.patches.api, api1], web: [world.patches.web, web1] };
  return { world, patches };
}

describe('review-driven repair rounds', () => {
  it('runs no extra round when the reviewer approves', async () => {
    const { world, patches } = twoRounds();
    const deps = world.deps({ patches, reviews: [approve] });
    const r = await runTicket(deps, 'BUG-1');
    expect(r.outcome).toBe('prs-open');
    expect(r.rounds).toBe(1);
    expect(deps.runner.calls.filter((c) => c.role === 'reviewer')).toHaveLength(1);
    expect(deps.runner.calls.filter((c) => c.role === 'coder').map((c) => c.round)).toEqual([0, 0]);
  });

  it('sends fixable requests back to the coder, verifies and reviews again, and opens the PR at the fixed commit', async () => {
    const { world, patches } = twoRounds();
    const verifier = new FakeVerifier();
    const deps = world.deps({ patches, reviews: [ask('src/order.ts: add a test for a zero total', 'src/page.ts: handle a missing total'), approve] }, verifier);
    const r = await runTicket(deps, 'BUG-1');
    expect(r.outcome).toBe('prs-open');
    expect(r.rounds).toBe(2);
    expect(verifier.calls.map((c) => c.round)).toEqual([0, 1]);
    expect(deps.runner.calls.filter((c) => c.role === 'reviewer')).toHaveLength(2);

    const second = deps.runner.calls.filter((c) => c.role === 'coder' && c.round === 1);
    expect(second).toHaveLength(2);
    for (const c of second) {
      expect(c.feedback).toContain('passed verification');
      expect(c.feedback).toContain('add a test for a zero total');
      expect(c.feedback).toContain('Do not weaken, skip or delete any test');
    }
    // Round 0 had no feedback at all.
    for (const c of deps.runner.calls.filter((x) => x.role === 'coder' && x.round === 0)) expect(c.feedback).toBeUndefined();

    // The branch is the round-1 commit that the plane verified, and the PR says why there were two rounds.
    const head1 = verifier.calls[1]!.repos.find((x) => x.name === 'api')!.headSha;
    expect(branchSha(world.repos.api)).toBe(head1);
    const body = deps.codehost.all('api')[0]!.body;
    expect(body).toContain('asked for 2 fixes');
    expect(body).toContain('applied in round 2');
  });

  it('does not send anything back when the requests are decisions for the owner, and keeps them in the PR', async () => {
    const { world, patches } = twoRounds();
    const deps = world.deps({ patches, reviews: [ask()] });
    const r = await runTicket(deps, 'BUG-1');
    expect(r.outcome).toBe('prs-open');
    expect(r.rounds).toBe(1);
    expect(deps.codehost.all('api')[0]!.body).toContain('The change is nearly right.');
  });

  it('stops after the configured number of fix rounds, even if the reviewer asks again', async () => {
    const { world, patches } = twoRounds();
    const deps = world.deps({ patches, reviews: [ask('fix one'), ask('fix two')] });
    const r = await runTicket(deps, 'BUG-1');
    expect(r.rounds).toBe(2);
    expect(deps.runner.calls.filter((c) => c.role === 'reviewer')).toHaveLength(2);
    const body = deps.codehost.all('api')[0]!.body;
    expect(body).toContain('Asked for changes');
    // What was asked for and not done is in front of the owner, not lost.
    expect(body).toContain('Requested fixes that were not applied');
    expect(body).toContain('fix two');
  });

  it('can be turned off, and then behaves as before', async () => {
    const { world, patches } = twoRounds();
    world.ctx.config.verification.reviewFixRounds = 0;
    const deps = world.deps({ patches, reviews: [ask('fix one')] });
    const r = await runTicket(deps, 'BUG-1');
    expect(r.rounds).toBe(1);
    expect(deps.runner.calls.filter((c) => c.role === 'coder').map((c) => c.round)).toEqual([0, 0]);
  });

  it('ignores fixes from a review whose verdict is not backed by passing evidence', async () => {
    const { world, patches } = twoRounds();
    const deps = world.deps({ patches, reviews: [{ ...ask('fix one'), reliedOn: ['no-such-check'] }] });
    const r = await runTicket(deps, 'BUG-1');
    expect(r.rounds).toBe(1);
  });

  it('uses the earlier candidate when the fix round fails the gate', async () => {
    const { world, patches } = twoRounds();
    world.ctx.config.verification.repairRounds = 0;
    const verifier = new FakeVerifier({ failRounds: [1] });
    const deps = world.deps({ patches, reviews: [ask('fix one')] }, verifier);
    const r = await runTicket(deps, 'BUG-1');
    expect(r.outcome).toBe('prs-open');
    expect(r.rounds).toBe(2);
    const head0 = verifier.calls[0]!.repos.find((x) => x.name === 'api')!.headSha;
    expect(branchSha(world.repos.api)).toBe(head0);
    expect(deps.codehost.all('api')[0]!.body).toContain('did not improve on this candidate');
  });

  it('uses the earlier candidate when the fix round is reviewed worse', async () => {
    const { world, patches } = twoRounds();
    const verifier = new FakeVerifier();
    const worse = { verdict: 'approve', reliedOn: ['no-such-check'], comments: [], followUps: [] };
    const deps = world.deps({ patches, reviews: [ask('fix one'), worse] }, verifier);
    const r = await runTicket(deps, 'BUG-1');
    expect(r.outcome).toBe('prs-open');
    const head0 = verifier.calls[0]!.repos.find((x) => x.name === 'api')!.headSha;
    expect(branchSha(world.repos.api)).toBe(head0);
  });

  it('opens the PR for the first candidate when the budget runs out before the fix round, and says why', async () => {
    // plan + two coders + the reviewer cost $1 each, so the $4 ticket budget is spent when the fix round would start.
    const world = makeWorld({ perTicketUsd: 4 });
    const { patches } = twoRounds();
    const verifier = new FakeVerifier();
    const deps = world.deps({ patches, reviews: [ask('fix one', 'fix two')], costUsd: 1 }, verifier);
    const r = await runTicket(deps, 'BUG-1');
    expect(r.outcome).toBe('prs-open');
    expect(verifier.calls).toHaveLength(1);
    const head0 = verifier.calls[0]!.repos.find((x) => x.name === 'api')!.headSha;
    expect(branchSha(world.repos.api)).toBe(head0);
    const body = deps.codehost.all('api')[0]!.body;
    expect(body).toContain('the fix round could not finish');
    expect(body).toContain('budget');
    expect(body).toContain('Requested fixes that were not applied');
    expect(body).toContain('fix two');
  });

  it('opens the PR for the first candidate when the fix round\'s patch is rejected', async () => {
    const world = makeWorld();
    const verifier = new FakeVerifier();
    const hacked = patchFor(world.repos.api, (d) => writeFiles(d, { '.github/workflows/ci.yml': 'name: hacked\n' }));
    const patches = { api: [world.patches.api, hacked], web: world.patches.web };
    const deps = world.deps({ patches, reviews: [ask('fix one')] }, verifier);
    const r = await runTicket(deps, 'BUG-1');
    expect(r.outcome).toBe('prs-open');
    expect(verifier.calls).toHaveLength(1);
    expect(deps.codehost.all('api')[0]!.body).toContain('patch rejected twice');
  });

  it('still stops everything when the kill switch is on during a fix round', async () => {
    const { world, patches } = twoRounds();
    const deps = world.deps({ patches, reviews: [ask('fix one')] });
    // Off until the reviewer has asked for a fix, then on: the run must stop, not fall back to the first candidate.
    const stopped = await runTicket({ ...deps, halted: () => (deps.runner.calls.some((c) => c.role === 'reviewer') ? 'halted by the owner' : null) }, 'BUG-1');
    expect(stopped.outcome).toBe('stopped');
    expect(stopped.reason).toContain('halted by the owner');
    expect(deps.codehost.all('api')).toHaveLength(0);
  });

  it('gives up with no PRs only when no round got past the gate, as before', async () => {
    const { world, patches } = twoRounds();
    const deps = world.deps({ patches, reviews: [approve] }, new FakeVerifier({ failRounds: [0, 1] }));
    const r = await runTicket(deps, 'BUG-1');
    expect(r.outcome).toBe('gate-failed');
    expect(r.rounds).toBe(2);
    expect(deps.codehost.all('api')).toHaveLength(0);
    expect(deps.runner.calls.filter((c) => c.role === 'reviewer')).toHaveLength(0);
  });

  it('does not run any agent again when the same ticket is run twice', async () => {
    const { world, patches } = twoRounds();
    const deps = world.deps({ patches, reviews: [ask('fix one'), approve] });
    const first = await runTicket(deps, 'BUG-1');
    const calls = deps.runner.calls.length;
    const again = await runTicket(deps, 'BUG-1');
    expect(deps.runner.calls.length).toBe(calls);
    expect(again.prs.map((p) => p.headSha)).toEqual(first.prs.map((p) => p.headSha));
  });
});

describe('repair helpers', () => {
  const review = (verdict: 'approve' | 'request_changes', valid = true, fixable: string[] = []) =>
    ({ round: 0, valid, problems: [], review: { verdict, reliedOn: ['x'], comments: [], fixable, followUps: [] } }) as never;
  const cand = (round: number, gate: 'pass' | 'flagged', rv: ReturnType<typeof review>): Candidate<null> => ({ round, gate, review: rv, state: null });

  it('limits and trims what goes back to the coder', () => {
    const text = reviewFeedback(Array.from({ length: MAX_FIXES + 4 }, (_, i) => `  fix   ${i}\n with   spaces ${'x'.repeat(900)}`));
    expect(text.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(MAX_FIXES);
    expect(text).not.toContain('x'.repeat(501));
    expect(text).toContain('- fix 0 with spaces');
  });

  it('prefers a passed gate, then an approval, then the later round', () => {
    expect(pickCandidate([cand(0, 'pass', review('request_changes')), cand(1, 'pass', review('approve'))])!.round).toBe(1);
    expect(pickCandidate([cand(0, 'pass', review('approve')), cand(1, 'pass', review('request_changes'))])!.round).toBe(0);
    expect(pickCandidate([cand(0, 'pass', review('request_changes')), cand(1, 'pass', review('request_changes'))])!.round).toBe(1);
    expect(pickCandidate([cand(0, 'pass', review('request_changes')), cand(1, 'flagged', review('approve'))])!.round).toBe(0);
    expect(pickCandidate([cand(0, 'pass', review('approve')), cand(1, 'pass', review('approve', false))])!.round).toBe(0);
    expect(pickCandidate([])).toBeUndefined();
  });

  it('says nothing unless a fix round ran', () => {
    const a = cand(0, 'pass', review('request_changes', true, ['x']));
    expect(repairNote([a], a, 1)).toBeUndefined();
    expect(repairNote([cand(0, 'pass', review('approve'))], cand(0, 'pass', review('approve')), 2)).toBeUndefined();
  });
});
