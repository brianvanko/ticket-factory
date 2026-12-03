import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { evidenceOnlyProblems, insideEvidenceDir, normaliseEvidenceDir, verifiedOrEvidenceOnly } from '../src/prset/evidence-integrity.js';
import { pushEvidence } from '../src/prset/evidence-push.js';

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
const sh = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).trim();

/** A bare "host" repo with the verified commit V on factory/T-1, and a working clone to build more commits in. */
function setup() {
  const bare = mkdtempSync(join(tmpdir(), 'ev-bare-'));
  execFileSync('git', ['init', '-q', '--bare', bare]);
  const work = mkdtempSync(join(tmpdir(), 'ev-work-'));
  sh(work, 'init', '-q');
  mkdirSync(join(work, 'src'));
  writeFileSync(join(work, 'src/a.ts'), 'export const a = 1;\n');
  sh(work, 'add', '-A');
  sh(work, ...ID, 'commit', '-q', '-m', 'verified');
  const verified = sh(work, 'rev-parse', 'HEAD');
  sh(work, 'push', '-q', bare, 'HEAD:refs/heads/factory/T-1');
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), text);
  };
  const commit = (msg: string) => {
    sh(work, 'add', '-A');
    sh(work, ...ID, 'commit', '-q', '-m', msg);
    return sh(work, 'rev-parse', 'HEAD');
  };
  const reset = () => sh(work, 'reset', '-q', '--hard', verified);
  return { bare, work, verified, put, commit, reset, push: (sha: string) => sh(work, 'push', '-q', bare, `${sha}:refs/heads/x-${sha.slice(0, 6)}`) };
}

describe('paths inside the evidence folder', () => {
  it('accepts plain files under the folder and nothing else', () => {
    expect(insideEvidenceDir('factory-evidence/T-1/index.md', 'factory-evidence')).toBe(true);
    expect(insideEvidenceDir('factory-evidence/T-1/gifs/a.gif', 'factory-evidence/')).toBe(true);
    for (const bad of ['src/a.ts', 'factory-evidence', 'factory-evidence-x/a', 'a/factory-evidence/b', 'factory-evidence/../src/a.ts', 'factory-evidence/./a', '/factory-evidence/a', 'factory-evidence\\a', 'factory-evidence//a', 'factory-evidence/.git/config', 'factory-evidence/T-1/.GIT/x']) {
      expect(insideEvidenceDir(bad, 'factory-evidence'), bad).toBe(false);
    }
  });

  it('refuses a folder name that is not a plain relative path', () => {
    for (const bad of ['', '..', 'a/../b', '.git', 'a\\b', '/']) expect(() => normaliseEvidenceDir(bad), bad).toThrow();
    expect(normaliseEvidenceDir('/factory-evidence/')).toBe('factory-evidence');
  });

  it('judges modes: a symlink, an executable or a submodule is not evidence', () => {
    const change = (over: Partial<{ status: string; oldMode: string; newMode: string; path: string }>) => ({ status: 'A', oldMode: '000000', newMode: '100644', path: 'factory-evidence/T-1/a.md', ...over });
    expect(evidenceOnlyProblems([change({})], 'factory-evidence')).toEqual([]);
    expect(evidenceOnlyProblems([change({ status: 'D', oldMode: '100644', newMode: '000000' })], 'factory-evidence')).toEqual([]);
    expect(evidenceOnlyProblems([change({ newMode: '120000' })], 'factory-evidence')[0]).toContain('not a regular file');
    expect(evidenceOnlyProblems([change({ newMode: '100755' })], 'factory-evidence')[0]).toContain('not a regular file');
    expect(evidenceOnlyProblems([change({ newMode: '160000' })], 'factory-evidence')[0]).toContain('not a regular file');
    expect(evidenceOnlyProblems([change({ status: 'T' })], 'factory-evidence')[0]).toContain('kind T');
    expect(evidenceOnlyProblems([change({ path: 'src/a.ts' })], 'factory-evidence')[0]).toContain('outside');
  });
});

describe('the head is the verified commit, or evidence on top of it', () => {
  it('accepts the verified commit itself and an evidence-only descendant, including a later one', async () => {
    const s = setup();
    expect((await verifiedOrEvidenceOnly(s.bare, s.verified, s.verified, 'factory-evidence')).ok).toBe(true);
    s.put('factory-evidence/T-1/index.md', '# evidence\n');
    const e1 = s.commit('evidence');
    s.put('factory-evidence/T-1/more.md', 'more\n');
    const e2 = s.commit('more evidence');
    s.push(e2);
    expect((await verifiedOrEvidenceOnly(s.bare, s.verified, e2, 'factory-evidence')).ok).toBe(true);
    expect(e1).not.toBe(e2);
  });

  it('refuses a descendant that also changes a source file', async () => {
    const s = setup();
    s.put('factory-evidence/T-1/index.md', '# evidence\n');
    s.put('src/a.ts', 'export const a = 2;\n');
    const e = s.commit('evidence and a sneaky change');
    s.push(e);
    const v = await verifiedOrEvidenceOnly(s.bare, s.verified, e, 'factory-evidence');
    expect(v.ok).toBe(false);
    expect(v.reasons.join()).toContain('src/a.ts');
  });

  it('refuses a file in a folder that only looks like the evidence folder', async () => {
    const s = setup();
    s.put('factory-evidence-x/T-1/index.md', 'x\n');
    const e1 = s.commit('lookalike');
    s.push(e1);
    expect((await verifiedOrEvidenceOnly(s.bare, s.verified, e1, 'factory-evidence')).ok).toBe(false);
    s.reset();
    s.put('docs/factory-evidence/T-1/index.md', 'x\n');
    const e2 = s.commit('nested lookalike');
    s.push(e2);
    expect((await verifiedOrEvidenceOnly(s.bare, s.verified, e2, 'factory-evidence')).ok).toBe(false);
  });

  it('refuses a symlink inside the folder, and a folder that is itself a symlink', async () => {
    const s = setup();
    mkdirSync(join(s.work, 'factory-evidence/T-1'), { recursive: true });
    symlinkSync('../../src/a.ts', join(s.work, 'factory-evidence/T-1/link.md'));
    const e1 = s.commit('symlink in the folder');
    s.push(e1);
    const v1 = await verifiedOrEvidenceOnly(s.bare, s.verified, e1, 'factory-evidence');
    expect(v1.ok).toBe(false);
    expect(v1.reasons.join()).toContain('not a regular file');
    s.reset();
    symlinkSync('src', join(s.work, 'factory-evidence'));
    const e2 = s.commit('the folder is a symlink');
    s.push(e2);
    expect((await verifiedOrEvidenceOnly(s.bare, s.verified, e2, 'factory-evidence')).ok).toBe(false);
  });

  it('refuses an executable file, and a head that does not descend from the verified commit', async () => {
    const s = setup();
    s.put('factory-evidence/T-1/run.sh', '#!/bin/sh\n');
    sh(s.work, 'add', '-A');
    sh(s.work, 'update-index', '--chmod=+x', 'factory-evidence/T-1/run.sh');
    sh(s.work, ...ID, 'commit', '-q', '-m', 'executable');
    const e1 = sh(s.work, 'rev-parse', 'HEAD');
    s.push(e1);
    expect((await verifiedOrEvidenceOnly(s.bare, s.verified, e1, 'factory-evidence')).ok).toBe(false);

    // A commit on a different line of history that happens to add only evidence is still not the verified commit's descendant.
    const other = mkdtempSync(join(tmpdir(), 'ev-other-'));
    sh(other, 'init', '-q');
    mkdirSync(join(other, 'factory-evidence/T-1'), { recursive: true });
    writeFileSync(join(other, 'factory-evidence/T-1/index.md'), 'x\n');
    sh(other, 'add', '-A');
    sh(other, ...ID, 'commit', '-q', '-m', 'unrelated');
    sh(other, 'push', '-q', s.bare, 'HEAD:refs/heads/unrelated');
    const v = await verifiedOrEvidenceOnly(s.bare, s.verified, sh(other, 'rev-parse', 'HEAD'), 'factory-evidence');
    expect(v.ok).toBe(false);
  });

  it('says no for a head the host cannot produce', async () => {
    const s = setup();
    const v = await verifiedOrEvidenceOnly(s.bare, s.verified, 'f'.repeat(40), 'factory-evidence');
    expect(v.ok).toBe(false);
  });
});

describe('pushing the evidence commit', () => {
  const branchTip = (bare: string) => sh(bare, 'rev-parse', 'refs/heads/factory/T-1');
  const files = [{ path: 'index.md', data: Buffer.from('# evidence\n') }, { path: 'gifs/one.gif', data: Buffer.from([1, 2, 3]) }];
  const opts = (s: ReturnType<typeof setup>, over = {}) => ({ repo: 'api', branch: 'factory/T-1', verifiedSha: s.verified, ticket: 'T-1', dir: 'factory-evidence', files, message: 'T-1: evidence', date: '2030-01-01T00:00:00Z', ...over });

  it('adds one commit on top of the verified commit that changes only the evidence folder', async () => {
    const s = setup();
    const sha = await pushEvidence(s.bare, opts(s), async () => branchTip(s.bare));
    expect(sha).not.toBe(s.verified);
    expect(branchTip(s.bare)).toBe(sha);
    expect(sh(s.bare, 'rev-parse', `${sha}^`)).toBe(s.verified);
    expect(sh(s.bare, 'diff', '--name-only', s.verified, sha).split('\n').sort()).toEqual(['factory-evidence/T-1/gifs/one.gif', 'factory-evidence/T-1/index.md']);
    expect((await verifiedOrEvidenceOnly(s.bare, s.verified, sha, 'factory-evidence')).ok).toBe(true);
  });

  it('finds its own evidence already on the branch after a crash, and does not push another', async () => {
    const s = setup();
    const first = await pushEvidence(s.bare, opts(s), async () => branchTip(s.bare));
    const again = await pushEvidence(s.bare, opts(s, { files: [{ path: 'index.md', data: Buffer.from('different bytes\n') }] }), async () => branchTip(s.bare));
    expect(again).toBe(first);
    expect(branchTip(s.bare)).toBe(first);
  });

  it('refuses when the branch holds something that is not the verified commit plus evidence', async () => {
    const s = setup();
    s.put('src/a.ts', 'export const a = 3;\n');
    const moved = s.commit('someone pushed');
    sh(s.work, 'push', '-q', '-f', s.bare, `${moved}:refs/heads/factory/T-1`);
    await expect(pushEvidence(s.bare, opts(s), async () => branchTip(s.bare))).rejects.toThrow(/neither the verified commit .* nor evidence/);
    expect(branchTip(s.bare)).toBe(moved);
  });

  it('refuses a branch that is not a factory branch, an illegal file path, and a ticket id that is not a folder name', async () => {
    const s = setup();
    await expect(pushEvidence(s.bare, opts(s, { branch: 'main' }), async () => s.verified)).rejects.toThrow(/may only push factory/);
    await expect(pushEvidence(s.bare, opts(s, { files: [{ path: '../src/a.ts', data: Buffer.from('x') }] }), async () => branchTip(s.bare))).rejects.toThrow(/illegal evidence path/);
    await expect(pushEvidence(s.bare, opts(s, { ticket: '../x' }), async () => branchTip(s.bare))).rejects.toThrow(/folder name/);
    expect(branchTip(s.bare)).toBe(s.verified);
  });

  it('pushes nothing for no files', async () => {
    const s = setup();
    expect(await pushEvidence(s.bare, opts(s, { files: [] }), async () => branchTip(s.bare))).toBe(s.verified);
  });
});
