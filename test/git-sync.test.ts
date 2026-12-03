import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { revParse, syncBranchFromOrigin } from '../src/util/git.js';

const sh = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8' }).trim();

function pair() {
  const origin = mkdtempSync(join(tmpdir(), 'sync-origin-'));
  sh(origin, 'init', '-q', '-b', 'main');
  writeFileSync(join(origin, 'a.txt'), '1');
  sh(origin, 'add', '-A');
  sh(origin, 'commit', '-q', '-m', 'one');
  sh(origin, 'branch', 'work');
  const clone = mkdtempSync(join(tmpdir(), 'sync-clone-'));
  execFileSync('git', ['clone', '-q', origin, clone]);
  return { origin, clone };
}

describe('bringing a local branch up to date with origin', () => {
  it('fast-forwards a branch that is not checked out, and reports that it moved', async () => {
    const { origin, clone } = pair();
    sh(clone, 'branch', 'tracked', 'origin/main');
    writeFileSync(join(origin, 'a.txt'), '2');
    sh(origin, 'commit', '-q', '-am', 'two');
    expect(await syncBranchFromOrigin(clone, 'main')).toBe(false); // main is checked out in the clone: git refuses, nothing changes
    sh(clone, 'checkout', '-q', '-b', 'other');
    expect(await syncBranchFromOrigin(clone, 'main')).toBe(true);
    expect(await revParse(clone, 'refs/heads/main')).toBe(sh(origin, 'rev-parse', 'main'));
  });

  it('does nothing and does not throw when there is no origin or the branch is unknown', async () => {
    const lone = mkdtempSync(join(tmpdir(), 'sync-lone-'));
    sh(lone, 'init', '-q', '-b', 'main');
    expect(await syncBranchFromOrigin(lone, 'main')).toBe(false);
    const { clone } = pair();
    expect(await syncBranchFromOrigin(clone, 'no-such-branch')).toBe(false);
  });

  it('never rewrites a local branch that has commits origin does not have', async () => {
    const { clone } = pair();
    sh(clone, 'checkout', '-q', '-b', 'side');
    sh(clone, 'branch', 'main2', 'main');
    writeFileSync(join(clone, 'b.txt'), 'local');
    sh(clone, 'checkout', '-q', 'main2');
    sh(clone, 'add', '-A');
    sh(clone, 'commit', '-q', '-m', 'local only');
    const local = sh(clone, 'rev-parse', 'main2');
    sh(clone, 'checkout', '-q', 'side');
    await syncBranchFromOrigin(clone, 'main2');
    expect(sh(clone, 'rev-parse', 'main2')).toBe(local);
  });
});
