import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runTicket } from '../src/orchestrator.js';
import type { Converter } from '../src/prset/evidence-folder.js';
import { listEvidenceFolders, openPrunePrs, planPrune } from '../src/prset/evidence-prune.js';
import { FakeVerifier, makeWorld } from './helpers.js';

const sh = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).trim();
const DAY = 86_400_000;

const fakeConverter: Converter = {
  async convert(inDir, outDir) {
    for (const f of readdirSync(inDir)) {
      if (f.endsWith('.webm')) writeFileSync(join(outDir, f.replace('.webm', '.gif')), Buffer.from('GIF89a'));
      else if (f.endsWith('.jpg')) copyFileSync(join(inDir, f), join(outDir, f));
    }
    return { ok: true };
  },
};

/** A ticket run with evidence on, whose PRs the "owner" then merged into main. */
async function mergedTicket() {
  const w = makeWorld();
  w.ctx.config.evidence.enabled = true;
  const dir = join(w.ctx.paths.state, 'runs', 'BUG-1', 'r0', 'logs', 'screenshots', 'L4-candidate-journeys');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '001-order-page.webm'), Buffer.alloc(500, 1));
  writeFileSync(join(dir, '001-order-page-01-open.jpg'), Buffer.alloc(300, 2));
  const deps = { ...w.deps({}, new FakeVerifier()), evidenceConverter: fakeConverter };
  await runTicket(deps, 'BUG-1');
  for (const repo of ['api', 'web'] as const) {
    const pr = deps.codehost.all(repo)[0]!;
    sh(w.repos[repo], 'checkout', '-q', 'main');
    sh(w.repos[repo], '-c', 'user.name=o', '-c', 'user.email=o@example.invalid', 'merge', '-q', '--no-ff', '-m', 'owner merge', pr.branch);
  }
  const outcome = (repo: 'api' | 'web', state: string) => {
    const pr = deps.codehost.all(repo)[0]!;
    deps.log.append({ key: `pr-outcome:BUG-1:${repo}:${pr.number}:${state}`, type: 'pr-outcome', ticket: 'BUG-1', payload: { repo, number: pr.number, state, openedSha: pr.headSha } });
  };
  return { w, deps, outcome };
}

describe('pruning old evidence', () => {
  it('lists the ticket folders at a commit', async () => {
    const { w } = await mergedTicket();
    expect(await listEvidenceFolders(w.repos.api, sh(w.repos.api, 'rev-parse', 'main'), 'factory-evidence')).toEqual(['BUG-1']);
    expect(await listEvidenceFolders(w.repos.api, sh(w.repos.api, 'rev-parse', 'main'), 'nothing-here')).toEqual([]);
  });

  it('keeps a folder whose PR is still open or not yet recorded as finished, and one that ended too recently', async () => {
    const { w, deps, outcome } = await mergedTicket();
    const d = { ctx: w.ctx, log: deps.log, codehost: deps.codehost, now: () => Date.now() + 30 * DAY };
    const none = await planPrune(d);
    expect(none.candidates).toEqual([]);
    expect(none.kept.map((k) => k.why).join()).toContain('not recorded as merged or closed yet');

    outcome('api', 'merged');
    outcome('web', 'merged');
    const recent = await planPrune({ ...d, now: () => Date.now() + 1 * DAY });
    expect(recent.candidates).toEqual([]);
    expect(recent.kept.map((k) => k.why).join()).toContain('ended less than 7 day(s) ago');
  });

  it('keeps a folder of a ticket this workspace never opened a PR for', async () => {
    const { w, deps, outcome } = await mergedTicket();
    outcome('api', 'merged');
    outcome('web', 'merged');
    mkdirSync(join(w.repos.api, 'factory-evidence/OTHER-9'), { recursive: true });
    writeFileSync(join(w.repos.api, 'factory-evidence/OTHER-9/index.md'), 'x\n');
    sh(w.repos.api, 'add', '-A');
    sh(w.repos.api, '-c', 'user.name=o', '-c', 'user.email=o@example.invalid', 'commit', '-q', '-m', 'someone else evidence');
    const plan = await planPrune({ ctx: w.ctx, log: deps.log, codehost: deps.codehost, now: () => Date.now() + 30 * DAY });
    expect(plan.candidates.map((c) => `${c.repo}:${c.ticket}`).sort()).toEqual(['api:BUG-1', 'web:BUG-1']);
    expect(plan.kept.find((k) => k.ticket === 'OTHER-9')?.why).toContain('not a ticket this workspace opened');
  });

  it('opens one draft PR per repo that deletes only the finished tickets\' folders, never merges it, and does not repeat it', async () => {
    const { w, deps, outcome } = await mergedTicket();
    outcome('api', 'closed');
    outcome('web', 'merged');
    const d = { ctx: w.ctx, log: deps.log, codehost: deps.codehost, now: () => Date.now() + 30 * DAY };
    const plan = await planPrune(d);
    expect(plan.candidates).toHaveLength(2);
    const mainBefore = sh(w.repos.api, 'rev-parse', 'main');
    const r = await openPrunePrs(d, plan);
    expect(r.opened.map((o) => o.repo).sort()).toEqual(['api', 'web']);
    const pr = deps.codehost.all('api').find((p) => p.title.startsWith('Prune old factory evidence'))!;
    expect(pr.title).toBe('Prune old factory evidence (1 ticket)');
    expect(pr.draft).toBe(true);
    expect(pr.branch).toMatch(/^factory\/evidence-prune-\d{4}-\d{2}-\d{2}$/);
    // The branch deletes the folder and nothing else; main is untouched and the PR is not merged.
    expect(sh(w.repos.api, 'diff', '--name-status', 'main', pr.branch).split('\n').every((l) => l.startsWith('D\tfactory-evidence/BUG-1/'))).toBe(true);
    expect(sh(w.repos.api, 'rev-parse', 'main')).toBe(mainBefore);
    expect(pr.mergedSha).toBeUndefined();
    // Asked again the same day, it opens nothing new.
    const again = await openPrunePrs(d, plan);
    expect(again.opened).toEqual([]);
    expect(again.skipped.join()).toContain('already exists');
  });
});
