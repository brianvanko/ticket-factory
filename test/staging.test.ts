import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runTicket } from '../src/orchestrator.js';
import type { Verifier } from '../src/verify/verifier.js';
import { FakeVerifier, makeWorld, sh } from './helpers.js';

const factoryBranches = (repo: string): string => sh(repo, 'git', ['branch', '--list', 'factory/*']).trim();
const hasCommit = (repo: string, sha: string): boolean => {
  try {
    sh(repo, 'git', ['cat-file', '-e', `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
};

describe('candidates are staged locally and pushed only after the gate (#6)', () => {
  it('verifies a commit that is not on the code host yet, and pushes that same commit afterwards', async () => {
    const world = makeWorld();
    const seen: { api: string; onHostDuring: string; stagedHas: boolean }[] = [];
    const inner = new FakeVerifier();
    const probe: Verifier = {
      async verify(input) {
        const head = input.repos.find((r) => r.name === 'api')!.headSha;
        seen.push({
          api: head,
          // While the plane is verifying, the real repo has no factory branch and no copy of the candidate.
          onHostDuring: factoryBranches(world.repos.api) + (hasCommit(world.repos.api, head) ? 'HAS-COMMIT' : ''),
          stagedHas: hasCommit(join(world.ctx.paths.state, 'staging', 'api.git'), head),
        });
        return inner.verify(input);
      },
    };
    const deps = world.deps({}, probe);
    const result = await runTicket(deps, 'BUG-1');
    expect(result.outcome).toBe('prs-open');
    expect(seen).toEqual([{ api: seen[0]!.api, onHostDuring: '', stagedHas: true }]);
    // After the gate, the branch on the host is exactly the verified commit, and the PR records it.
    expect(sh(world.repos.api, 'git', ['rev-parse', 'factory/BUG-1']).trim()).toBe(seen[0]!.api);
    expect(result.prs.find((p) => p.repo === 'api')!.headSha).toBe(seen[0]!.api);
    expect(deps.log.get<{ headSha: string }>('branch:api:BUG-1:r0')!.payload.headSha).toBe(seen[0]!.api);
  });

  it('never puts a candidate that fails the gate on the code host', async () => {
    const world = makeWorld();
    const deps = world.deps({}, new FakeVerifier({ failRounds: [0, 1] }));
    const result = await runTicket(deps, 'BUG-1');
    expect(result.outcome).toBe('gate-failed');
    expect(factoryBranches(world.repos.api)).toBe('');
    expect(factoryBranches(world.repos.web)).toBe('');
    expect(deps.log.get('branch:api:BUG-1:r0')).toBeUndefined();
    // The candidates exist, locally, for the evidence.
    const staged = readdirSync(join(world.ctx.paths.state, 'staging'));
    expect(staged.sort()).toEqual(['api.git', 'web.git']);
    expect(deps.log.get('stage:api:BUG-1:r1')).toBeDefined();
  });

  it('pushes only the final round after a repair round, and leaves the first attempt off the host', async () => {
    const world = makeWorld();
    const deps = world.deps({}, new FakeVerifier({ failRounds: [0] }));
    const result = await runTicket(deps, 'BUG-1');
    expect(result.outcome).toBe('prs-open');
    const r0 = deps.log.get<{ headSha: string }>('stage:api:BUG-1:r0')!.payload.headSha;
    const r1 = deps.log.get<{ headSha: string }>('stage:api:BUG-1:r1')!.payload.headSha;
    expect(sh(world.repos.api, 'git', ['rev-parse', 'factory/BUG-1']).trim()).toBe(r1);
    if (r0 !== r1) expect(hasCommit(world.repos.api, r0)).toBe(false);
  });

  it('refuses to publish over a branch that already exists on the host', async () => {
    const world = makeWorld();
    // Someone created factory/BUG-1 in api already.
    sh(world.repos.api, 'git', ['branch', 'factory/BUG-1', 'main']);
    sh(world.repos.api, 'git', ['checkout', '-q', 'factory/BUG-1']);
    writeFileSync(join(world.repos.api, 'NOTE.md'), 'a person was here\n');
    sh(world.repos.api, 'git', ['add', '-A']);
    sh(world.repos.api, 'git', ['-c', 'user.name=p', '-c', 'user.email=p@x.invalid', 'commit', '-q', '-m', 'person']);
    sh(world.repos.api, 'git', ['checkout', '-q', 'main']);
    const person = sh(world.repos.api, 'git', ['rev-parse', 'factory/BUG-1']).trim();
    await expect(runTicket(world.deps({}), 'BUG-1')).rejects.toThrow(/someone else changed it, so it was not overwritten/);
    expect(sh(world.repos.api, 'git', ['rev-parse', 'factory/BUG-1']).trim()).toBe(person);
  });
});

describe('integration crash reconciliation (#8)', () => {
  const setup = () => {
    const world = makeWorld();
    for (const r of [world.repos.api, world.repos.web]) sh(r, 'git', ['branch', 'factory-integration', 'main']);
    world.ctx.config.autonomy.integrationBranch = 'factory-integration';
    const tip = (repo: string, ref: string) => sh(repo, 'git', ['rev-parse', ref]).trim();
    return { world, tip };
  };
  /** The code host "crashes" right after its Nth merge succeeds, before the factory can write that merge to its log. */
  const crashAfterMerge = (deps: ReturnType<ReturnType<typeof makeWorld>['deps']>, nth: number): void => {
    const real = deps.codehost.integrate.bind(deps.codehost);
    let n = 0;
    deps.codehost.integrate = async (...args) => {
      const res = await real(...args);
      if (res.merged && ++n === nth) throw new Error('simulated crash after the merge');
      return res;
    };
  };

  it('finds a half-merged set after a crash, records it, merges nothing more and opens a revert', async () => {
    const { world, tip } = setup();
    const webBefore = tip(world.repos.web, 'factory-integration');
    const crashing = world.deps({});
    crashing.sleep = async () => {};
    crashAfterMerge(crashing, 1);
    await expect(runTicket(crashing, 'BUG-1')).rejects.toThrow(/simulated crash after the merge/);
    // The host has api merged; the log never heard of it.
    expect(crashing.log.get('integrated:api:BUG-1')).toBeUndefined();
    expect(tip(world.repos.web, 'factory-integration')).toBe(webBefore);

    const resumed = world.deps({});
    resumed.sleep = async () => {};
    const result = await runTicket(resumed, 'BUG-1');
    expect(result.notIntegrated?.join()).toMatch(/HALF-MERGED SET: api#1 already merged/);
    expect(result.integrated?.map((m) => m.repo)).toEqual(['api']);
    expect(result.reverts?.map((r) => r.repo)).toEqual(['api']);
    // web was not merged, and api's merge is now in the log with its restore tag.
    expect(tip(world.repos.web, 'factory-integration')).toBe(webBefore);
    expect(resumed.log.get('integrated:api:BUG-1')).toBeDefined();
    expect(resumed.log.get('integrated:web:BUG-1')).toBeUndefined();
    expect(resumed.log.all('BUG-1').some((e) => e.type === 'half-merged')).toBe(true);

    // Running it again changes nothing: no second revert, nothing merged.
    const again = world.deps({});
    again.sleep = async () => {};
    const third = await runTicket(again, 'BUG-1');
    expect(third.reverts?.map((r) => r.repo)).toEqual(['api']);
    expect(tip(world.repos.web, 'factory-integration')).toBe(webBefore);
    expect(again.log.all('BUG-1').filter((e) => e.type === 'revert')).toHaveLength(1);
  });

  it('adopts a merge the log missed when the whole set did merge, and carries on', async () => {
    const { world } = setup();
    const crashing = world.deps({});
    crashing.sleep = async () => {};
    crashAfterMerge(crashing, 2);
    await expect(runTicket(crashing, 'BUG-1')).rejects.toThrow(/simulated crash/);
    expect(crashing.log.get('integrated:api:BUG-1')).toBeDefined();
    expect(crashing.log.get('integrated:web:BUG-1')).toBeUndefined();

    const resumed = world.deps({});
    resumed.sleep = async () => {};
    const result = await runTicket(resumed, 'BUG-1');
    expect(result.notIntegrated).toBeUndefined();
    expect(result.integrated?.map((m) => m.repo)).toEqual(['api', 'web']);
    expect(resumed.log.get('integrated:web:BUG-1')).toBeDefined();
    expect(resumed.log.all('BUG-1').some((e) => e.type === 'half-merged')).toBe(false);
  });
});

describe('resume trusts the log, not files (#14)', () => {
  it('stops when the evidence file was changed after it was recorded', async () => {
    const world = makeWorld();
    const first = await runTicket(world.deps({}), 'BUG-1');
    expect(first.outcome).toBe('prs-open');
    const file = join(world.ctx.paths.state, 'runs', 'BUG-1', 'r0', 'evidence.json');
    const doctored = JSON.parse((await import('node:fs')).readFileSync(file, 'utf8')) as { gate: string };
    doctored.gate = 'fail';
    writeFileSync(file, JSON.stringify(doctored, null, 2));
    const again = await runTicket(world.deps({}), 'BUG-1');
    expect(again.outcome).toBe('stopped');
    expect(again.reason).toMatch(/does not match the hash the log recorded/);
  });

  it('stops when the evidence file is gone', async () => {
    const world = makeWorld();
    await runTicket(world.deps({}), 'BUG-1');
    const file = join(world.ctx.paths.state, 'runs', 'BUG-1', 'r0', 'evidence.json');
    (await import('node:fs')).rmSync(file);
    expect(existsSync(file)).toBe(false);
    const again = await runTicket(world.deps({}), 'BUG-1');
    expect(again.outcome).toBe('stopped');
    expect(again.reason).toMatch(/missing or does not match/);
  });

  it('stops when a patch blob was changed on disk', async () => {
    const world = makeWorld();
    await expect(runTicket(world.deps({ crashOnCall: 3 }), 'BUG-1')).rejects.toThrow(/simulated crash/);
    const patch = world.open().log.get<{ blob: string }>('patch:api:BUG-1:r0')!.payload.blob;
    writeFileSync(join(world.ctx.paths.state, 'blobs', patch), 'diff --git a/x b/x\n');
    const resumed = await runTicket(world.deps({}), 'BUG-1');
    expect(resumed.outcome).toBe('stopped');
    expect(resumed.reason).toMatch(/does not match its hash/);
    expect(factoryBranches(world.repos.api)).toBe('');
  });
});
