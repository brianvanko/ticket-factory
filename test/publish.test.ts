import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runTicket } from '../src/orchestrator.js';
import type { MergeIntent, MergeState } from '../src/prset/codehost.js';
import { LocalCodeHost } from '../src/prset/local-codehost.js';
import { pushPatch } from '../src/prset/push.js';
import { reconcileSet } from '../src/prset/reconcile.js';
import { Staging } from '../src/prset/staging.js';
import { FakeVerifier, makeWorld, sh } from './helpers.js';

const rev = (repo: string, ref: string): string => sh(repo, 'git', ['rev-parse', ref]).trim();
const branches = (repo: string): string => sh(repo, 'git', ['branch', '--list', 'factory/*', '--format=%(refname:short)']).trim();
const DATE = '2026-01-01T00:00:00Z';

describe('what is published is what was verified (review 2, #4)', () => {
  const opts = (world: ReturnType<typeof makeWorld>, over: object = {}) => ({ repo: 'api', branch: 'factory/PUB-1', baseSha: rev(world.repos.api, 'main'), patch: world.patches.api, message: 'fix', date: DATE, ...over });

  it('refuses, before writing anything, when the commit to be pushed is not the verified one', async () => {
    const world = makeWorld();
    await expect(pushPatch(world.repos.api, opts(world, { expectSha: 'a'.repeat(40) }), async () => null)).rejects.toThrow(/not the one that was verified.*nothing was pushed/);
    expect(branches(world.repos.api)).toBe('');
  });

  it('pushes the staged object itself, not a rebuild from the patch', async () => {
    const world = makeWorld();
    const staging = new Staging(world.ctx.paths.state, new LocalCodeHost(world.ctx.serviceMap, world.ctx.paths.state));
    const staged = await staging.stage(opts(world));
    // The patch is garbage on purpose: if the push rebuilt the commit from it, this would fail.
    const pushed = await pushPatch(world.repos.api, opts(world, { patch: 'not a patch', staged: staging.staged('api', staged), expectSha: staged, expectPrevious: null }), async () => null);
    expect(pushed).toBe(staged);
    expect(rev(world.repos.api, 'factory/PUB-1')).toBe(staged);
  });

  it('refuses a staged ref that holds a different object than its name says', async () => {
    const world = makeWorld();
    const staging = new Staging(world.ctx.paths.state, new LocalCodeHost(world.ctx.serviceMap, world.ctx.paths.state));
    const good = await staging.stage(opts(world));
    const other = await staging.stage(opts(world, { message: 'something else' }));
    expect(other).not.toBe(good);
    const dir = join(world.ctx.paths.state, 'staging', 'api.git');
    // Someone repoints the staged ref for `good` at another commit.
    sh(dir, 'git', ['update-ref', `refs/staging/${good}`, other]);
    await expect(pushPatch(world.repos.api, opts(world, { staged: staging.staged('api', good), expectSha: good, expectPrevious: null }), async () => null)).rejects.toThrow(/holds .*nothing was pushed/);
    expect(branches(world.repos.api)).toBe('');
  });

  it('puts a flagged candidate under factory/flagged/, apart from the branches a repo\'s own CI may trust', async () => {
    const world = makeWorld();
    const flags = [{ kind: 'assertions-removed', repo: 'api', file: 'src/order.spec.ts', detail: '1 assertion(s) removed, 0 added' }];
    const deps = world.deps({}, new FakeVerifier({ flags }));
    const result = await runTicket(deps, 'BUG-1');
    expect(result.evidence?.gate).toBe('flagged');
    expect(branches(world.repos.api)).toBe('factory/flagged/BUG-1');
    expect(deps.codehost.all('api')[0]!.branch).toBe('factory/flagged/BUG-1');
  });

  it('puts a passing candidate under factory/<ticket>', async () => {
    const world = makeWorld();
    const deps = world.deps({});
    const result = await runTicket(deps, 'BUG-1');
    expect(result.evidence?.gate).toBe('pass');
    expect(branches(world.repos.api)).toBe('factory/BUG-1');
  });
});

describe('a lease lost mid-run stops the run before the next external write (review 2, #13)', () => {
  it('notices at the moment of the write, without waiting for the heartbeat', async () => {
    const world = makeWorld();
    // A long lease: the heartbeat will not fire during this test, so only a check at the write can notice the loss.
    const deps = { ...world.deps({}), leaseTtlMs: 600_000 };
    const real = deps.verifier.verify.bind(deps.verifier);
    deps.verifier.verify = async (input) => {
      const out = await real(input);
      // Another worker takes the ticket right after verification, before the factory publishes.
      (deps.log as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => void } } }).db.prepare('UPDATE leases SET owner = ?, expires_at = ? WHERE ticket = ?').run('thief', Date.now() + 600_000, 'BUG-1');
      return out;
    };
    const result = await runTicket(deps, 'BUG-1');
    expect(result.outcome).toBe('stopped');
    expect(result.reason).toMatch(/lease lost/);
    // Nothing reached the code host, and no PR was opened.
    expect(branches(world.repos.api)).toBe('');
    expect(deps.codehost.all('api')).toHaveLength(0);
  });
});

describe('a merge is the factory\'s only if it matches what the factory wrote down (review 2, #5, #8)', () => {
  const members = [{ repo: 'api', number: 1, branch: 'factory/BUG-1', headSha: 'a'.repeat(40) }];
  const intent: MergeIntent = { repo: 'api', number: 1, headSha: 'a'.repeat(40), base: 'factory-integration', expectedBase: 'b'.repeat(40), restoreTag: 'restore/BUG-1-x' };
  const host = (s: MergeState) => ({ mergeState: async () => s });
  const merged = (over: Partial<MergeState> = {}): MergeState => ({ state: 'merged', mergedSha: 'c'.repeat(40), base: 'factory-integration', headSha: 'a'.repeat(40), onBase: true, ...over });

  it('adopts a merge that matches the recorded intent', async () => {
    const r = await reconcileSet(host(merged()), members, new Map([['api', intent]]));
    expect(r.merged).toEqual([{ repo: 'api', number: 1, mergedSha: 'c'.repeat(40) }]);
    expect(r.anomalies).toEqual([]);
  });

  it('does not adopt a merge nobody said the factory would do', async () => {
    const r = await reconcileSet(host(merged()), members, new Map());
    expect(r.merged).toEqual([]);
    expect(r.anomalies[0]!.why).toMatch(/never recorded an intent/);
  });

  it('does not adopt a merge into another branch, of another head, or whose commit is not in the destination', async () => {
    for (const [over, why] of [[{ base: 'main' }, /into main/], [{ headSha: 'd'.repeat(40) }, /merged head dddddddd/], [{ onBase: false }, /not in the destination/]] as const) {
      const r = await reconcileSet(host(merged(over)), members, new Map([['api', intent]]));
      expect(r.merged).toEqual([]);
      expect(r.anomalies[0]!.why).toMatch(why);
    }
  });

  it('stops with an anomaly report, merges nothing and opens no revert, when a PR of the set was merged some other way', async () => {
    const world = makeWorld();
    for (const r of [world.repos.api, world.repos.web]) sh(r, 'git', ['branch', 'factory-integration', 'main']);
    world.ctx.config.autonomy.integrationBranch = 'factory-integration';
    const deps = world.deps({});
    deps.sleep = async () => {};
    const webBefore = rev(world.repos.web, 'factory-integration');
    const apiBefore = rev(world.repos.api, 'factory-integration');
    // The host says api#1 is merged into main (a person retargeted and merged it). The factory never wrote down an intent for it.
    const realState = deps.codehost.mergeState.bind(deps.codehost);
    deps.codehost.mergeState = async (repo, number) => (repo === 'api' ? { state: 'merged', mergedSha: 'f'.repeat(40), base: 'main', headSha: deps.codehost.all('api')[0]!.headSha, onBase: true } : realState(repo, number));
    const result = await runTicket(deps, 'BUG-1');
    expect(result.notIntegrated?.join()).toMatch(/MERGE ANOMALY: api#1 is merged but the factory never recorded an intent to merge it/);
    expect(result.integrated).toBeUndefined();
    expect(result.reverts).toBeUndefined();
    expect(deps.log.all('BUG-1').some((e) => e.type === 'merge-anomaly')).toBe(true);
    expect(deps.log.all('BUG-1').some((e) => e.type === 'revert')).toBe(false);
    expect(rev(world.repos.web, 'factory-integration')).toBe(webBefore);
    expect(rev(world.repos.api, 'factory-integration')).toBe(apiBefore);
  });

  it('writes the intent before the merge, and finds a merge whose PR record was lost to a crash (local host)', async () => {
    const world = makeWorld();
    for (const r of [world.repos.api, world.repos.web]) sh(r, 'git', ['branch', 'factory-integration', 'main']);
    world.ctx.config.autonomy.integrationBranch = 'factory-integration';
    const deps = world.deps({});
    deps.sleep = async () => {};
    const result = await runTicket(deps, 'BUG-1');
    expect(result.integrated?.map((m) => m.repo)).toEqual(['api', 'web']);
    expect(deps.log.get<MergeIntent>('merge-intent:api:BUG-1')?.payload).toMatchObject({ number: 1, base: 'factory-integration' });
    // The crash: the branch moved, but the PR record never learned it.
    const file = join(world.ctx.paths.state, 'codehost', 'api.prs.json');
    const prs = JSON.parse(readFileSync(file, 'utf8')) as { mergedSha?: string; mergeIntent?: { mergedSha: string } }[];
    expect(prs[0]!.mergeIntent?.mergedSha).toBe(prs[0]!.mergedSha);
    const mergedSha = prs[0]!.mergedSha;
    delete prs[0]!.mergedSha;
    writeFileSync(file, JSON.stringify(prs));
    const fresh = new LocalCodeHost(world.ctx.serviceMap, world.ctx.paths.state);
    const state = await fresh.mergeState('api', 1);
    expect(state).toMatchObject({ state: 'merged', mergedSha, base: 'factory-integration', onBase: true });
    // And the record was healed, so the next read agrees without the intent.
    expect((JSON.parse(readFileSync(file, 'utf8')) as { mergedSha?: string }[])[0]!.mergedSha).toBe(mergedSha);
  });
});
