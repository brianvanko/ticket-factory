import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { rebuild } from '../src/log/state.js';
import { runTicket } from '../src/orchestrator.js';
import { republish } from '../src/prset/republish.js';
import { Staging } from '../src/prset/staging.js';
import { FakeVerifier, makeWorld, sh, writeFiles, type World } from './helpers.js';

/** A ticket taken to a PR set, as `run` does. */
async function opened() {
  const world = makeWorld();
  const deps = world.deps({});
  await runTicket(deps, 'BUG-1');
  return { world, deps };
}

/** A person adds a commit to the factory's PR branch of `repo`, the way a hand correction would. */
function humanCommit(world: World, repo: 'api' | 'web', file: string, text: string): string {
  const dir = world.repos[repo];
  sh(dir, 'git', ['checkout', '-q', 'factory/BUG-1']);
  writeFiles(dir, { [file]: text });
  sh(dir, 'git', ['add', '-A']);
  sh(dir, 'git', ['-c', 'user.name=person', '-c', 'user.email=p@example.invalid', 'commit', '-q', '-m', 'correct a slip']);
  const head = sh(dir, 'git', ['rev-parse', 'HEAD']).trim();
  sh(dir, 'git', ['checkout', '-q', 'main']);
  return head;
}

function depsFor(world: World, deps: Awaited<ReturnType<typeof opened>>['deps'], verifier = new FakeVerifier()) {
  return {
    ctx: world.ctx,
    log: deps.log,
    tracker: deps.tracker,
    codehost: deps.codehost,
    staging: new Staging(world.ctx.paths.state, deps.codehost),
    verifier,
    outDir: (id: string) => join(world.dir, 'out', id),
  };
}

describe('factory republish', () => {
  it('does nothing when every PR branch is where the last verification left it', async () => {
    const { world, deps } = await opened();
    const verifier = new FakeVerifier();
    const r = await republish(depsFor(world, deps, verifier), 'BUG-1');
    expect(r.nothing).toBe(true);
    expect(verifier.calls).toHaveLength(0);
  });

  it('re-verifies the commit a person added, and rewrites the PR: head, title, status and a note on the review', async () => {
    const { world, deps } = await opened();
    const before = deps.codehost.all('api')[0]!;
    const newHead = humanCommit(world, 'api', 'NOTES.md', 'a correction\n');
    expect(newHead).not.toBe(before.headSha);

    const verifier = new FakeVerifier();
    const r = await republish(depsFor(world, deps, verifier), 'BUG-1');

    expect(r.nothing).toBe(false);
    expect(r.changed).toEqual([{ repo: 'api', number: before.number, from: before.headSha, to: newHead }]);
    // the plane was asked about the new commit, with the base unchanged
    const asked = verifier.calls[0]!.repos.find((x) => x.name === 'api')!;
    expect(asked.headSha).toBe(newHead);
    // the PR now points at it and says what happened to the review
    const after = deps.codehost.all('api')[0]!;
    expect(after.headSha).toBe(newHead);
    expect(after.body).toContain(`Commits added since: api ${before.headSha.slice(0, 7)} to ${newHead.slice(0, 7)}`);
    expect(after.body).toContain('The reviewer was not run again.');
    expect(after.title).toContain('· passed');
    // the log records the new verified set, and status shows it
    const state = rebuild(deps.log).get('BUG-1')!;
    expect(state.prs.find((p) => p.repo === 'api')!.headSha).toBe(newHead);
    expect(deps.log.all('BUG-1').filter((e) => e.type === 'republish')).toHaveLength(1);
  });

  it('is safe to run twice: the second time every branch is where the first republish left it', async () => {
    const { world, deps } = await opened();
    humanCommit(world, 'api', 'NOTES.md', 'a correction\n');
    await republish(depsFor(world, deps), 'BUG-1');
    const again = new FakeVerifier();
    expect((await republish(depsFor(world, deps, again), 'BUG-1')).nothing).toBe(true);
    expect(again.calls).toHaveLength(0);
    // and --force re-verifies anyway
    const forced = new FakeVerifier();
    expect((await republish(depsFor(world, deps, forced), 'BUG-1', { force: true })).nothing).toBe(false);
    expect(forced.calls).toHaveLength(1);
  });

  it('shows a failed verification as failed instead of keeping the old verdict', async () => {
    const { world, deps } = await opened();
    humanCommit(world, 'web', 'src/page.ts', 'export const broken = true;\n');
    const r = await republish(depsFor(world, deps, new FakeVerifier({ failRounds: [0] })), 'BUG-1');
    expect(r.evidence!.gate).toBe('fail');
    for (const repo of ['api', 'web'] as const) {
      const pr = deps.codehost.all(repo)[0]!;
      expect(pr.body.split('\n')[0]).toContain('❌');
      expect(pr.body).toContain('A check failed, so this is not ready.');
      expect(pr.title).toContain('· failed');
    }
    expect(rebuild(deps.log).get('BUG-1')!.gate).toBe('fail');
  });

  it('re-verifies the whole set, so the PR that did not move is refreshed too', async () => {
    const { world, deps } = await opened();
    const verifier = new FakeVerifier();
    humanCommit(world, 'web', 'src/page.ts', 'export const fixed = true;\n');
    await republish(depsFor(world, deps, verifier), 'BUG-1');
    const heads = Object.fromEntries(verifier.calls[0]!.repos.map((x) => [x.name, x.headSha]));
    expect(heads.api).toBe(deps.codehost.all('api')[0]!.headSha);
    expect(heads.web).toBe(deps.codehost.all('web')[0]!.headSha);
    expect(deps.codehost.all('api')[0]!.body.split('\n')[0]).toContain('✅');
    expect(deps.codehost.all('api')[0]!.body).toContain('All checks passed.');
  });

  it('refuses a ticket that has no PR set', async () => {
    const world = makeWorld();
    const deps = world.deps({});
    await expect(republish(depsFor(world, deps), 'BUG-1')).rejects.toThrow(/no PR set/);
  });
});
