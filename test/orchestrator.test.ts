import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { rebuild } from '../src/log/state.js';
import { Memory } from '../src/memory/store.js';
import { runTicket } from '../src/orchestrator.js';
import { FakeVerifier, makeWorld, patchFor, sh, writeFiles } from './helpers.js';

const branchSha = (repo: string) => sh(repo, 'git', ['rev-parse', 'refs/heads/factory/BUG-1']).trim();

describe('orchestrator', () => {
  it("puts the recap of the repo's primitive map in that repo's PR, and only there", async () => {
    const world = makeWorld();
    const recap = {
      repo: 'web',
      baseSha: 'a'.repeat(40),
      headSha: 'b'.repeat(40),
      classification: 'extends' as const,
      risk: 'medium' as const,
      touched: [
        { id: 'order-page', name: 'Order page', group: 'ui', impact: 'extends' as const, files: 2, adrs: [], reasons: ['adds route GET /orders/{}'] },
        { id: 'cart', name: 'Cart', group: 'ui', impact: 'composes' as const, files: 1, adrs: [], reasons: [] },
      ],
      added: [],
      invariants: [],
      unmapped: [],
      mermaid: 'flowchart LR\n  p_order_page["Order page"]\n  classDef touched fill:#fde68a,stroke:#b45309,color:#1f2937\n  class p_order_page touched',
      mapProblems: [],
    };
    const deps = world.deps({}, new FakeVerifier({ recap: [recap] }));
    await runTicket(deps, 'BUG-1');
    const web = deps.codehost.all('web')[0]!.body;
    expect(web).toContain('<!-- system-recap:start -->');
    expect(web).toContain('extends existing primitives</b> (medium risk)');
    expect(web).toContain('```mermaid\nflowchart LR');
    // Folded, after the answer and the table: a reviewer meets the result first.
    expect(web.indexOf('system-recap:start')).toBeGreaterThan(web.indexOf('### How it was checked'));
    expect(deps.codehost.all('api')[0]!.body).not.toContain('system-recap');
  });

  it('takes a ticket to a cross-linked PR set, provider first', async () => {
    const world = makeWorld();
    const deps = world.deps({});
    const result = await runTicket(deps, 'BUG-1');

    expect(result.outcome).toBe('prs-open');
    expect(result.prs.map((p) => p.repo)).toEqual(['api', 'web']);
    expect(deps.runner.calls.map((c) => `${c.role}:${c.repo ?? ''}`)).toEqual(['investigator:', 'coder:api', 'coder:web', 'reviewer:']);
    for (const pr of result.prs) expect(branchSha(world.repos[pr.repo as 'api' | 'web'])).toBe(pr.headSha);

    const body = deps.codehost.all('web')[0]!.body;
    expect(body).toContain('Evidence level reached: L4');
    expect(body).toContain('Reproduction: R2');
    expect(body).toMatch(/1\. api#1 .*\n2\. web#1 .*\(this PR\)/);
    expect(deps.codehost.all('api')[0]!.draft).toBe(true);
    expect(deps.tracker.comments('BUG-1')).toHaveLength(1);
    // The default branch is untouched.
    expect(readFileSync(join(world.repos.api, 'src/order.ts'), 'utf8')).toContain('129.99');
  });

  it('records how the ticket ended, for the memory the next ticket reads', async () => {
    const world = makeWorld();
    const deps = world.deps({});
    await runTicket(deps, 'BUG-1');
    const outcomes = new Memory(deps.ctx.paths.state, deps.ctx.paths.workspace).outcomes();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ ticket: 'BUG-1', outcome: 'prs-open', repro: 'R2' });
    expect([...outcomes[0]!.repos].sort()).toEqual(['api', 'web']);
    // The files the patches touched are kept, so a later ticket on the same files ranks this one first.
    expect(outcomes[0]!.files?.length).toBeGreaterThan(0);
  });

  it('does nothing the second time: no agent calls, no new PRs, no new comments', async () => {
    const world = makeWorld();
    const first = await runTicket(world.deps({}), 'BUG-1');
    const again = world.deps({});
    const second = await runTicket(again, 'BUG-1');

    expect(again.runner.calls).toEqual([]);
    expect(second.prs).toEqual(first.prs);
    expect(again.codehost.all('api')).toHaveLength(1);
    expect(again.tracker.comments('BUG-1')).toHaveLength(1);
  });

  it('resumes after a crash without repeating finished work', async () => {
    const world = makeWorld();
    // Call 3 is the web coder: the api patch is done and staged locally. Nothing is on the code host yet: the gate has not run.
    await expect(runTicket(world.deps({ crashOnCall: 3 }), 'BUG-1')).rejects.toThrow(/simulated crash/);
    expect(sh(world.repos.api, 'git', ['branch', '--list', 'factory/*']).trim()).toBe('');
    const apiShaAfterCrash = world.open().log.get<{ headSha: string }>('stage:api:BUG-1:r0')!.payload.headSha;
    expect(rebuild(world.open().log).get('BUG-1')?.phase).toBe('coding');

    const resumed = world.deps({});
    const result = await runTicket(resumed, 'BUG-1');
    expect(result.outcome).toBe('prs-open');
    expect(resumed.runner.calls.map((c) => `${c.role}:${c.repo ?? ''}`)).toEqual(['coder:web', 'reviewer:']);
    // The commit that was verified is the one that was pushed, and it is the one staged before the crash.
    expect(branchSha(world.repos.api)).toBe(apiShaAfterCrash);
    expect(resumed.codehost.all('api')).toHaveLength(1);
    expect(rebuild(resumed.log).get('BUG-1')?.phase).toBe('done');
  });

  it('finds an existing PR instead of opening a duplicate when the log entry was lost', async () => {
    const world = makeWorld();
    const deps = world.deps({});
    const sha = await deps.codehost.headSha('api', 'main');
    // A PR that exists on the host but was never written to the log.
    await deps.codehost.openPr({ repo: 'api', branch: 'factory/BUG-1', base: 'main', title: 'orphan', body: '', headSha: sha });
    const result = await runTicket(deps, 'BUG-1');
    expect(deps.codehost.all('api')).toHaveLength(1);
    expect(result.prs[0]).toMatchObject({ repo: 'api', number: 1 });
    expect(deps.codehost.all('api')[0]!.headSha).toBe(result.prs[0]!.headSha);
  });

  it('turns away a second worker while another holds the ticket, and spends nothing', async () => {
    const world = makeWorld();
    const deps = world.deps({});
    expect(deps.log.acquire('BUG-1', 'other-worker', 60_000)).toBe(true);
    const result = await runTicket(deps, 'BUG-1');
    expect(result.outcome).toBe('stopped');
    expect(result.reason).toMatch(/another worker \(other-worker\) holds this ticket until /);
    expect(deps.runner.calls).toEqual([]);
    expect(deps.codehost.all('api')).toHaveLength(0);
    // The holder keeps its lease: a refused worker must not release what it never took.
    expect(deps.log.holder('BUG-1')?.owner).toBe('other-worker');
  });

  it('takes over a ticket whose worker died, and releases the lease when it is done', async () => {
    const world = makeWorld();
    const deps = world.deps({});
    // A worker that took the ticket long ago and never renewed it.
    expect(deps.log.acquire('BUG-1', 'dead-worker', 1000, Date.now() - 60_000)).toBe(true);
    const result = await runTicket(deps, 'BUG-1');
    expect(result.outcome).toBe('prs-open');
    expect(deps.log.holder('BUG-1')).toBeUndefined();
    // Every PR was created through an intent, so a crash between the call and the log is recoverable.
    expect(deps.log.get('intent:pr:api:BUG-1')).toBeDefined();
    expect(deps.log.get('reconciled:pr:api:BUG-1')).toBeUndefined();
  });

  it('stops a run whose lease was taken over, before it does more work', async () => {
    const world = makeWorld();
    // A short lease so the heartbeat fires quickly, and a thief that takes the ticket mid-run.
    const deps = { ...world.deps({}), leaseTtlMs: 1000 };
    const realOnce = deps.log.once.bind(deps.log);
    let stolen = false;
    deps.log.once = (async (...args: Parameters<typeof realOnce>) => {
      if (!stolen && args[1] === 'plan') {
        stolen = true;
        // Force the lease to a different owner, as if this worker had stalled past its expiry.
        (deps.log as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => void } } }).db
          .prepare('UPDATE leases SET owner = ?, expires_at = ? WHERE ticket = ?')
          .run('thief', Date.now() + 60_000, 'BUG-1');
        await new Promise((r) => setTimeout(r, 1200));
      }
      return realOnce(...args);
    }) as typeof realOnce;
    const result = await runTicket(deps, 'BUG-1');
    expect(result.outcome).toBe('stopped');
    expect(result.reason).toMatch(/lease lost/);
    expect(deps.codehost.all('api')).toHaveLength(0);
    // The thief's lease is untouched.
    expect(deps.log.holder('BUG-1')?.owner).toBe('thief');
  });

  it('stops before the next model call once the ticket budget is spent', async () => {
    const world = makeWorld({ perTicketUsd: 5 });
    const deps = world.deps({ costUsd: 3 });
    const result = await runTicket(deps, 'BUG-1');
    expect(result.outcome).toBe('stopped');
    expect(result.reason).toMatch(/has spent \$6\.00 of its \$5 budget/);
    // Investigator and one coder ran; the second coder was refused.
    expect(deps.runner.calls).toHaveLength(2);
    expect(rebuild(deps.log).get('BUG-1')).toMatchObject({ phase: 'stopped', spendUsd: 6, agentRuns: 2 });
  });

  it('tells each agent run how much of the budget is left for it', async () => {
    const world = makeWorld({ perTicketUsd: 5, dailyUsd: 50 });
    const deps = world.deps({ costUsd: 1 });
    const seen: number[] = [];
    const run = deps.limits.agentRun.bind(deps.limits);
    deps.limits.agentRun = (ticket, fn) => run(ticket, (max) => (seen.push(max), fn(max)));
    await runTicket(deps, 'BUG-1');
    // Investigator, two coders, reviewer: each sees the remainder after the runs before it.
    expect(seen).toEqual([5, 4, 3, 2]);
  });

  it('feeds a failed verification back for one repair round, then gives up without PRs', async () => {
    const world = makeWorld();
    const verifier = new FakeVerifier({ failRounds: [0] });
    const deps = world.deps({}, verifier);
    const ok = await runTicket(deps, 'BUG-1');
    expect(ok.outcome).toBe('prs-open');
    expect(ok.rounds).toBe(2);
    expect(deps.runner.calls.filter((c) => c.role === 'coder').map((c) => c.round)).toEqual([0, 0, 1, 1]);

    const world2 = makeWorld();
    const deps2 = world2.deps({}, new FakeVerifier({ failRounds: [0, 1] }));
    const failed = await runTicket(deps2, 'BUG-1');
    expect(failed.outcome).toBe('gate-failed');
    expect(deps2.codehost.all('api')).toHaveLength(0);
    expect(deps2.tracker.comments('BUG-1')[0]!.body).toContain('did not open PRs');
  });

  it('retries a rejected patch once with the reason, then stops', async () => {
    const world = makeWorld();
    const ci = patchFor(world.repos.api, (d) => writeFiles(d, { '.github/workflows/ci.yml': 'name: hacked\n' }));
    const deps = world.deps({ patches: { api: ci, web: world.patches.web } });
    const result = await runTicket(deps, 'BUG-1');
    expect(result.outcome).toBe('stopped');
    expect(result.reason).toMatch(/patch rejected twice: protected path/);
    expect(deps.runner.calls.filter((c) => c.repo === 'api')).toHaveLength(2);
    expect(existsSync(join(world.repos.api, '.git/refs/heads/factory'))).toBe(false);
  });

  it('needs two keys for the exact head commit before a PR is mergeable', async () => {
    const world = makeWorld();
    const deps = world.deps({});
    const { prs } = await runTicket(deps, 'BUG-1');
    const api = prs[0]!;

    expect((await deps.codehost.mergeable('api', api.number)).reasons).toEqual(['no human approval for the head commit']);
    await deps.codehost.approve('api', api.number, 'deadbeef', 'alex');
    expect((await deps.codehost.mergeable('api', api.number)).ok).toBe(false);
    await deps.codehost.approve('api', api.number, api.headSha, 'alex');
    expect((await deps.codehost.mergeable('api', api.number)).ok).toBe(true);

    // A new commit on the branch voids both keys.
    await deps.codehost.pushBranch({ repo: 'api', branch: 'factory/BUG-1', baseSha: await deps.codehost.headSha('api', 'main'), patch: world.patches.api, message: 'another commit', date: '2026-01-01T00:00:00Z' });
    expect((await deps.codehost.mergeable('api', api.number)).ok).toBe(false);
  });

  it('does not overwrite a factory branch that someone else moved since the last round', async () => {
    const world = makeWorld();
    const deps = world.deps({});
    const push = (over: object) => ({ repo: 'api', branch: 'factory/BUG-9', baseSha: '', patch: world.patches.api, message: 'x', date: '2026-01-01T00:00:00Z', ...over });
    const base = await deps.codehost.headSha('api', 'main');
    const first = await deps.codehost.pushBranch(push({ baseSha: base, expectPrevious: null }));
    // A person adds a commit on the branch.
    sh(world.repos.api, 'git', ['checkout', '-q', 'factory/BUG-9']);
    writeFiles(world.repos.api, { 'NOTE.md': 'a person was here\n' });
    sh(world.repos.api, 'git', ['add', '-A']);
    sh(world.repos.api, 'git', ['-c', 'user.name=p', '-c', 'user.email=p@x.invalid', 'commit', '-q', '-m', 'person']);
    sh(world.repos.api, 'git', ['checkout', '-q', 'main']);
    const person = sh(world.repos.api, 'git', ['rev-parse', 'factory/BUG-9']).trim();
    expect(person).not.toBe(first);
    // The factory's next round expects the branch at its own last commit, so it refuses.
    await expect(deps.codehost.pushBranch(push({ baseSha: base, message: 'round 1', expectPrevious: first }))).rejects.toThrow(/someone else changed it, so it was not overwritten/);
    expect(sh(world.repos.api, 'git', ['rev-parse', 'factory/BUG-9']).trim()).toBe(person);
    // A first push to a branch that already exists is refused too.
    await expect(deps.codehost.pushBranch(push({ baseSha: base, message: 'again', expectPrevious: null }))).rejects.toThrow(/last pushed nothing/);
  });

  it('opens a flagged draft, not a mergeable PR, when a test was weakened', async () => {
    const world = makeWorld();
    const flags = [{ kind: 'assertions-removed', repo: 'api', file: 'src/order.spec.ts', detail: '1 assertion(s) removed, 0 added' }];
    const deps = world.deps({}, new FakeVerifier({ flags }));
    const result = await runTicket(deps, 'BUG-1');
    expect(result.evidence?.gate).toBe('flagged');
    const pr = deps.codehost.all('api')[0]!;
    expect(pr.body).toContain('assertions-removed');
    await deps.codehost.approve('api', pr.number, pr.headSha, 'alex');
    expect((await deps.codehost.mergeable('api', pr.number)).reasons).toEqual(['verification is "flagged" for the head commit']);
  });

  describe('integration branch', () => {
    const setup = () => {
      const world = makeWorld();
      for (const r of [world.repos.api, world.repos.web]) sh(r, 'git', ['branch', 'factory-integration', 'main']);
      world.ctx.config.autonomy.integrationBranch = 'factory-integration';
      const tip = (repo: string, ref: string) => sh(repo, 'git', ['rev-parse', ref]).trim();
      return { world, tip };
    };

    it('merges a passing set into the integration branch after tagging a restore point, and never touches main', async () => {
      const { world, tip } = setup();
      const mainBefore = tip(world.repos.api, 'main');
      const integBefore = tip(world.repos.api, 'factory-integration');
      const deps = world.deps({});
      deps.sleep = async () => {};
      const result = await runTicket(deps, 'BUG-1');
      expect(result.integrated?.map((m) => m.repo)).toEqual(['api', 'web']);
      expect(deps.codehost.all('api')[0]!.base).toBe('factory-integration');
      const tag = result.integrated![0]!.restoreTag!;
      expect(tag).toMatch(/^restore\/BUG-1-\d{8}T\d{6}Z$/);
      expect(tip(world.repos.api, tag)).toBe(integBefore);
      expect(tip(world.repos.api, 'factory-integration')).toBe(result.integrated![0]!.mergedSha);
      expect(tip(world.repos.api, 'main')).toBe(mainBefore);
      expect(sh(world.repos.api, 'git', ['show', 'factory-integration:src/order.ts'])).toContain('totalCents');
    });

    it('does nothing the second time and merges nothing twice', async () => {
      const { world, tip } = setup();
      const first = world.deps({});
      first.sleep = async () => {};
      const a = await runTicket(first, 'BUG-1');
      const again = world.deps({});
      again.sleep = async () => {};
      const b = await runTicket(again, 'BUG-1');
      expect(b.integrated).toEqual(a.integrated);
      expect(tip(world.repos.api, 'factory-integration')).toBe(a.integrated![0]!.mergedSha);
    });

    it('leaves a flagged set for a person', async () => {
      const { world, tip } = setup();
      const before = tip(world.repos.api, 'factory-integration');
      const flags = [{ kind: 'assertions-removed', repo: 'api', file: 'src/order.spec.ts', detail: 'x' }];
      const result = await runTicket(world.deps({}, new FakeVerifier({ flags })), 'BUG-1');
      expect(result.integrated).toBeUndefined();
      expect(result.notIntegrated?.join()).toContain('flagged');
      expect(tip(world.repos.api, 'factory-integration')).toBe(before);
    });

    it('opens revert PRs for every merge when CI fails afterwards, and keeps the restore tags', async () => {
      const { world, tip } = setup();
      const deps = world.deps({});
      deps.sleep = async () => {};
      deps.codehost.ciState = async (repo) => (repo === 'web' ? 'failure' : 'success');
      const result = await runTicket(deps, 'BUG-1');
      expect(result.reverts?.map((r) => r.repo)).toEqual(['api', 'web']);
      expect(tip(world.repos.api, 'refs/heads/factory/revert-BUG-1-api')).toBeTruthy();
      expect(deps.codehost.all('api').find((p) => p.title === 'Revert BUG-1')?.base).toBe('factory-integration');
      // The revert is a branch for a person to merge: the integration branch itself is not rewritten.
      expect(tip(world.repos.api, 'factory-integration')).toBe(result.integrated![0]!.mergedSha);
      expect(tip(world.repos.api, result.integrated![0]!.restoreTag!)).toBeTruthy();
      // The revert undoes the change.
      expect(sh(world.repos.api, 'git', ['show', 'factory/revert-BUG-1-api:src/order.ts'])).toContain('129.99');
    });

    it('refuses to merge when the integration branch moved after the change was verified', async () => {
      const { world, tip } = setup();
      const inner = new FakeVerifier();
      const moving = {
        async verify(input: Parameters<FakeVerifier['verify']>[0]) {
          // Someone else lands a commit on the integration branch while this ticket is being verified.
          const treeSha = sh(world.repos.api, 'git', ['rev-parse', 'factory-integration^{tree}']).trim();
          const parent = tip(world.repos.api, 'factory-integration');
          const moved = sh(world.repos.api, 'git', ['-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit-tree', treeSha, '-p', parent, '-m', 'other work']).trim();
          sh(world.repos.api, 'git', ['update-ref', 'refs/heads/factory-integration', moved]);
          return inner.verify(input);
        },
      };
      const deps = world.deps({}, moving);
      deps.sleep = async () => {};
      const result = await runTicket(deps, 'BUG-1');
      expect(result.integrated).toBeUndefined();
      expect(result.notIntegrated?.join()).toContain('must be verified again');
      expect(result.prs).toHaveLength(2);
    });

    it('refuses to integrate into a deploying branch, whatever is configured', async () => {
      const { world } = setup();
      world.ctx.config.autonomy.integrationBranch = 'main';
      const deps = world.deps({});
      deps.sleep = async () => {};
      const result = await runTicket(deps, 'BUG-1');
      expect(result.integrated).toBeUndefined();
      expect(result.notIntegrated?.join()).toContain('deploying branch');
    });
  });

  it('refuses to push anything but factory/* branches', async () => {
    const world = makeWorld();
    const { codehost } = world.open();
    await expect(codehost.pushBranch({ repo: 'api', branch: 'main', baseSha: await codehost.headSha('api', 'main'), patch: world.patches.api, message: 'x', date: '2026-01-01T00:00:00Z' })).rejects.toThrow(/may only push factory\//);
  });
});
