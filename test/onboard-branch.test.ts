import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { repoLine } from '../src/doctor.js';
import { gitFacts } from '../src/onboard.js';

const sh = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8' }).trim();

/** A repository whose first branch is `first`, with one commit. */
function repo(first: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'onb-branch-')));
  sh(dir, 'init', '-q', '-b', first);
  writeFileSync(join(dir, 'a.txt'), 'x');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

describe('the default branch onboarding writes', () => {
  it('is the repository default, not the branch that happens to be checked out', async () => {
    const dir = repo('master');
    sh(dir, 'checkout', '-q', '-b', 'feature/x');
    expect((await gitFacts(dir)).defaultBranch).toBe('master');
  });

  it('is master for a master repository on a detached HEAD, not main', async () => {
    const dir = repo('master');
    sh(dir, 'checkout', '-q', '--detach');
    expect((await gitFacts(dir)).defaultBranch).toBe('master');
  });

  it('follows origin/HEAD when the repository has one', async () => {
    const dir = repo('trunk');
    sh(dir, 'checkout', '-q', '-b', 'other');
    sh(dir, 'update-ref', 'refs/remotes/origin/trunk', 'trunk');
    sh(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
    expect((await gitFacts(dir)).defaultBranch).toBe('trunk');
  });

  it('is the only branch when there is only one, whatever it is called', async () => {
    expect((await gitFacts(repo('develop'))).defaultBranch).toBe('develop');
  });

  it('refuses to guess when several branches exist and none is main or master', async () => {
    const dir = repo('alpha');
    sh(dir, 'branch', 'beta');
    await expect(gitFacts(dir)).rejects.toThrow(/default branch/);
  });
});

describe('the doctor line for a repository', () => {
  it('says the branch is missing when the folder exists but the branch does not', () => {
    const line = repoLine('app', '/work/app', 'main', null, true);
    expect(line.ok).toBe(false);
    expect(line.detail).toMatch(/branch main does not exist/);
    expect(line.detail).not.toMatch(/factory fixtures/);
  });

  it('says the folder is missing when it is', () => {
    expect(repoLine('app', '/work/app', 'main', null, false).detail).toMatch(/not found/);
  });

  it('is ok with the commit when the branch resolves', () => {
    const line = repoLine('app', '/work/app', 'main', 'abcdef1234567890', true);
    expect(line.ok).toBe(true);
    expect(line.detail).toContain('main=abcdef123456');
  });
});
