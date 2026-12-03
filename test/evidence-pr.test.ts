import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Converter } from '../src/prset/evidence-folder.js';
import { evidenceFolderSection } from '../src/prset/evidence-section.js';
import { runTicket } from '../src/orchestrator.js';
import { republish } from '../src/prset/republish.js';
import { Staging } from '../src/prset/staging.js';
import { makeWorld, FakeVerifier } from './helpers.js';

const sh = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).trim();

/** Stands in for ffmpeg: a GIF per recording, and the pictures as they are. */
const fakeConverter: Converter = {
  async convert(inDir, outDir) {
    for (const f of readdirSync(inDir)) {
      if (f.endsWith('.webm')) writeFileSync(join(outDir, f.replace(/\.webm$/, '.gif')), Buffer.from('GIF89a-fake'));
      else if (f.endsWith('.jpg')) copyFileSync(join(inDir, f), join(outDir, f));
    }
    return { ok: true };
  },
};

/** What the plane's journeys leave behind, in the run folder the orchestrator will read. */
function journeyFiles(stateDir: string, ticket: string, withEmail = false) {
  const dir = join(stateDir, 'runs', ticket, 'r0', 'logs', 'screenshots', 'L4-candidate-journeys');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '001-order-page.webm'), Buffer.alloc(900, 1));
  writeFileSync(join(dir, '001-order-page-01-open.jpg'), Buffer.alloc(300, 2));
  writeFileSync(join(dir, '001-order-page-02-total.jpg'), Buffer.alloc(300, 3));
  writeFileSync(join(dir, '001-order-page-02-total.trace.zip'), Buffer.alloc(100, 4));
  if (withEmail) writeFileSync(join(dir, '002-sign-in-for-ada@example.com.webm'), Buffer.alloc(10, 5));
}

describe('evidence in the repository', () => {
  it('adds one evidence-only commit to the PR branch, shows it in the PR, and the PR is still mergeable at the verified commit', async () => {
    const w = makeWorld();
    w.ctx.config.evidence.enabled = true;
    journeyFiles(w.ctx.paths.state, 'BUG-1');
    const deps = { ...w.deps({}, new FakeVerifier()), evidenceConverter: fakeConverter };
    const r = await runTicket(deps, 'BUG-1');
    expect(r.outcome).toBe('prs-open');

    const pr = deps.codehost.all('api')[0]!;
    const tip = sh(w.repos.api, 'rev-parse', `refs/heads/${pr.branch}`);
    expect(pr.headSha).toBe(tip);
    const verified = sh(w.repos.api, 'rev-parse', `${tip}^`);
    expect(tip).not.toBe(verified);
    // The commit adds the ticket's folder and nothing else.
    const changed = sh(w.repos.api, 'diff', '--name-only', verified, tip).split('\n').sort();
    expect(changed).toEqual(['factory-evidence/BUG-1/gifs/001-order-page.gif', 'factory-evidence/BUG-1/index.md', 'factory-evidence/BUG-1/screenshots/001-order-page-01-open.jpg', 'factory-evidence/BUG-1/screenshots/001-order-page-02-total.jpg', 'factory-evidence/BUG-1/videos/001-order-page.webm']);
    expect(sh(w.repos.api, 'show', `${tip}:factory-evidence/BUG-1/index.md`)).toContain('001-order-page');

    // The PR text shows it, with links that name the evidence commit's files.
    expect(pr.body).toContain('### Evidence: what the browser did');
    expect(pr.body).toContain('factory-evidence/BUG-1/gifs/001-order-page.gif');
    expect(pr.body).toContain('adds only the evidence folder');
    // The result is recorded at the head the PR has (the local host keeps checks per PR head; GitHub also keeps the one on the verified commit).
    expect(pr.checks.filter((c) => c.name === 'factory/verification').map((c) => c.sha)).toEqual([tip]);

    // The head is not the verified commit, yet it is what was verified plus evidence: mergeable once a person approves it.
    await deps.codehost.approve('api', pr.number, tip, 'owner');
    expect(await deps.codehost.mergeable('api', pr.number, verified)).toEqual({ ok: true, reasons: [] });
  });

  it('merges the PR with its evidence commit into the integration branch when the set passes, because the head is still the verified commit plus evidence', async () => {
    const w = makeWorld();
    for (const r of [w.repos.api, w.repos.web]) sh(r, 'branch', 'factory-integration', 'main');
    w.ctx.config.autonomy.integrationBranch = 'factory-integration';
    w.ctx.config.evidence.enabled = true;
    journeyFiles(w.ctx.paths.state, 'BUG-1');
    const deps = { ...w.deps({}, new FakeVerifier()), evidenceConverter: fakeConverter };
    deps.sleep = async () => {};
    const result = await runTicket(deps, 'BUG-1');
    expect(result.notIntegrated ?? []).toEqual([]);
    expect(result.integrated?.map((m) => m.repo)).toEqual(['api', 'web']);
    expect(sh(w.repos.api, 'show', 'factory-integration:factory-evidence/BUG-1/index.md')).toContain('001-order-page');
    expect(sh(w.repos.api, 'show', 'factory-integration:src/order.ts')).toContain('totalCents');
  });

  it('refuses to merge when a commit on top of the verified one changes anything outside the evidence folder', async () => {
    const w = makeWorld();
    for (const r of [w.repos.api, w.repos.web]) sh(r, 'branch', 'factory-integration', 'main');
    w.ctx.config.autonomy.integrationBranch = 'factory-integration';
    w.ctx.config.evidence.enabled = true;
    journeyFiles(w.ctx.paths.state, 'BUG-1');
    const deps = { ...w.deps({}, new FakeVerifier()), evidenceConverter: fakeConverter };
    deps.sleep = async () => {};
    // After the PRs are open and the reviewer has run, someone pushes a source change onto the api branch.
    const real = deps.codehost.findPr.bind(deps.codehost);
    let tampered = false;
    deps.codehost.findPr = async (repo: string, branch: string) => {
      const pr = await real(repo, branch);
      if (pr && repo === 'api' && !tampered && deps.runner.calls.some((c) => c.role === 'reviewer') && pr.body.includes('Evidence')) {
        tampered = true;
        const work = join(w.dir, 'tamper');
        mkdirSync(work, { recursive: true });
        sh(work, 'init', '-q');
        sh(work, 'fetch', '-q', w.repos.api, `refs/heads/${branch}`);
        sh(work, 'checkout', '-q', '--detach', 'FETCH_HEAD');
        writeFileSync(join(work, 'src/order.ts'), 'export const totalCents = 1;\n');
        sh(work, 'add', '-A');
        sh(work, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'sneaky');
        sh(work, 'push', '-q', w.repos.api, `HEAD:refs/heads/${branch}`);
        const tip = sh(work, 'rev-parse', 'HEAD');
        await deps.codehost.updatePr('api', pr.number, { headSha: tip });
        return { ...pr, headSha: tip };
      }
      return pr;
    };
    const result = await runTicket(deps, 'BUG-1');
    expect(result.integrated ?? []).toEqual([]);
    expect((result.notIntegrated ?? []).join()).toContain('is not at the commit that was verified');
    expect(sh(w.repos.api, 'show', 'factory-integration:src/order.ts')).not.toContain('totalCents = 1');
  });

  it('publishes nothing when evidence is off, and nothing for a ticket with no journeys', async () => {
    const off = makeWorld();
    journeyFiles(off.ctx.paths.state, 'BUG-1');
    const d1 = { ...off.deps({}, new FakeVerifier()), evidenceConverter: fakeConverter };
    await runTicket(d1, 'BUG-1');
    const p1 = d1.codehost.all('api')[0]!;
    expect(sh(off.repos.api, 'ls-tree', '-r', '--name-only', p1.headSha)).not.toContain('factory-evidence');
    expect(p1.body).not.toContain('### Evidence: what the browser did');

    const none = makeWorld();
    none.ctx.config.evidence.enabled = true;
    const d2 = { ...none.deps({}, new FakeVerifier()), evidenceConverter: fakeConverter };
    await runTicket(d2, 'BUG-1');
    const p2 = d2.codehost.all('api')[0]!;
    expect(sh(none.repos.api, 'ls-tree', '-r', '--name-only', p2.headSha)).not.toContain('factory-evidence');
  });

  it('keeps the evidence section and the evidence commit when the PR is republished', async () => {
    const w = makeWorld();
    w.ctx.config.evidence.enabled = true;
    journeyFiles(w.ctx.paths.state, 'BUG-1');
    const deps = { ...w.deps({}, new FakeVerifier()), evidenceConverter: fakeConverter };
    await runTicket(deps, 'BUG-1');
    const before = deps.codehost.all('api')[0]!;
    const staging = new Staging(w.ctx.paths.state, deps.codehost);
    const res = await republish({ ctx: w.ctx, log: deps.log, tracker: deps.tracker, codehost: deps.codehost, verifier: new FakeVerifier(), staging, outDir: (id: string) => join(w.ctx.paths.state, 'runs', id, 'republish-test') }, 'BUG-1', { force: true });
    expect(res.nothing).toBe(false);
    const after = deps.codehost.all('api')[0]!;
    expect(after.headSha).toBe(before.headSha);
    expect(after.body).toContain('### Evidence: what the browser did');
    expect(after.body).not.toContain('Commits added since');
  });

  it('refuses an agent patch that touches the evidence folder', async () => {
    const { validatePatch } = await import('../src/sandbox/patch-validate.js');
    const w = makeWorld();
    const base = sh(w.repos.api, 'rev-parse', 'HEAD');
    mkdirSync(join(w.repos.api, 'factory-evidence/T-9'), { recursive: true });
    writeFileSync(join(w.repos.api, 'factory-evidence/T-9/index.md'), 'faked\n');
    sh(w.repos.api, 'add', '-A');
    // Not trimmed: a patch must end with its newline.
    const patch = execFileSync('git', ['-C', w.repos.api, 'diff', '--cached', '--binary', '--no-color'], { encoding: 'utf8' });
    sh(w.repos.api, 'reset', '-q');
    const v = await validatePatch(w.repos.api, base, patch, { maxBytes: 100000, maxFiles: 10, protectedPaths: [], allowedPaths: ['**'] });
    expect(v.ok).toBe(false);
    expect(v.errors.join()).toContain("the factory's evidence folder");
  });
});

describe('the Evidence section of the PR', () => {
  const links = (over = {}) => ({
    sha: 'e'.repeat(40),
    folder: 'factory-evidence/T-1',
    notes: ['Over the 4000 KB limit, so left out: 1 video(s).'],
    files: [
      { path: 'factory-evidence/T-1/index.md', kind: 'index' as const, url: 'https://h/index.md?raw=true' },
      { path: 'factory-evidence/T-1/gifs/001-checkout.gif', kind: 'gif' as const, url: 'https://h/g1.gif?raw=true' },
      { path: 'factory-evidence/T-1/screenshots/001-checkout-01-open.jpg', kind: 'shot' as const, url: 'https://h/s1.jpg?raw=true' },
      { path: 'factory-evidence/T-1/videos/001-checkout.webm', kind: 'video' as const, url: 'https://h/v1.webm?raw=true' },
    ],
    ...over,
  });

  it('embeds GIFs and screenshots, links the videos and the index, and passes the notes on', () => {
    const text = evidenceFolderSection(links()).join('\n');
    expect(text).toContain('### Evidence: what the browser did');
    expect(text).toContain('<img src="https://h/g1.gif?raw=true" alt="checkout" width="480">');
    expect(text).toContain('<img src="https://h/s1.jpg?raw=true"');
    // the video's link sits right under the GIF of the same run
    expect(text).toContain('[▶ video](https://h/v1.webm?raw=true)');
    expect(text.indexOf('<img src="https://h/g1.gif?raw=true"')).toBeLessThan(text.indexOf('[▶ video](https://h/v1.webm?raw=true)'));
    expect(text).toContain('[All journeys and results](https://h/index.md?raw=true)');
    expect(text).toContain('Over the 4000 KB limit');
    expect(text).toContain('factory evidence prune');
  });

  it('names the reproduction before and after a fix in words', () => {
    const f = (path: string, kind: 'gif' | 'shot') => ({ path, kind, url: `https://h/${path}` });
    const text = evidenceFolderSection(links({ files: [f('d/gifs/R2-base-repro-001-repro.gif', 'gif'), f('d/gifs/R2-candidate-repro-001-repro.gif', 'gif')] })).join('\n');
    expect(text).toContain('**Reproduction on the old code**');
    expect(text).toContain('**Reproduction on the new code**');
  });

  it('shows only a few GIFs and screenshots inline and says how many more there are', () => {
    const many = links({ files: [...Array.from({ length: 9 }, (_, i) => ({ path: `f/gifs/${i}-j.gif`, kind: 'gif' as const, url: `https://h/${i}.gif` })), ...Array.from({ length: 7 }, (_, i) => ({ path: `f/screenshots/${i}-s.jpg`, kind: 'shot' as const, url: `https://h/${i}.jpg` }))] });
    const text = evidenceFolderSection(many).join('\n');
    expect(text.match(/<img src="https:\/\/h\/\d\.gif"/g)).toHaveLength(6);
    expect(text).toContain('3 more GIF(s)');
    expect(text).toContain('3 more screenshot(s)');
  });
});
