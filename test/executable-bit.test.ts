import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { validatePatch, type PatchRules } from '../src/sandbox/patch-validate.js';

const sh = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
const rules = (over: Partial<PatchRules> = {}): PatchRules => ({ maxBytes: 100000, maxFiles: 20, protectedPaths: [], allowedPaths: ['**'], ...over });

/** A repo with `existing` files at HEAD; `change` edits the working tree, and the patch is what git makes of it. */
function repo(existing: string[], change: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'xbit-'));
  sh(dir, 'init', '-q');
  sh(dir, 'config', 'core.fileMode', 'true');
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  for (const f of existing) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), '#!/bin/sh\necho hi\n');
  }
  sh(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '-A');
  sh(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'base');
  const sha = sh(dir, 'rev-parse', 'HEAD').trim();
  change(dir);
  sh(dir, 'add', '-A');
  return { dir, sha, patch: sh(dir, 'diff', '--cached', '--binary', '--no-color') };
}

const add = (dir: string, path: string, mode: number) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), '#!/bin/sh\necho hi\n');
  chmodSync(join(dir, path), mode);
};

describe('the executable bit', () => {
  it('refuses a mode-only change that makes an ordinary file executable', async () => {
    const { dir, sha, patch } = repo(['src/tool.js'], (d) => chmodSync(join(d, 'src/tool.js'), 0o755));
    const v = await validatePatch(dir, sha, patch, rules());
    expect(v.ok).toBe(false);
    expect(v.errors.join(' ')).toMatch(/executable/);
  });

  it('refuses a new executable file outside scripts and bin', async () => {
    const { dir, sha, patch } = repo([], (d) => add(d, 'src/run.sh', 0o755));
    expect((await validatePatch(dir, sha, patch, rules())).errors.join(' ')).toMatch(/executable/);
  });

  it('allows a new executable file in scripts or bin', async () => {
    const a = repo([], (d) => add(d, 'scripts/run.sh', 0o755));
    expect((await validatePatch(a.dir, a.sha, a.patch, rules())).ok).toBe(true);
    const b = repo([], (d) => add(d, 'tools/bin/run.sh', 0o755));
    expect((await validatePatch(b.dir, b.sha, b.patch, rules())).ok).toBe(true);
  });

  it('allows an ordinary new file and an edit to a file that is already executable', async () => {
    const a = repo([], (d) => add(d, 'src/ok.ts', 0o644));
    expect((await validatePatch(a.dir, a.sha, a.patch, rules())).ok).toBe(true);
    const b = repo(['scripts/x.sh'], (d) => {
      chmodSync(join(d, 'scripts/x.sh'), 0o755);
    });
    // Making a script in scripts/ executable is allowed too.
    expect((await validatePatch(b.dir, b.sha, b.patch, rules())).ok).toBe(true);
    const c = repo(['src/y.sh'], (d) => {
      chmodSync(join(d, 'src/y.sh'), 0o755);
      sh(d, 'add', '-A');
    });
    sh(c.dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'now executable');
    const sha2 = sh(c.dir, 'rev-parse', 'HEAD').trim();
    writeFileSync(join(c.dir, 'src/y.sh'), '#!/bin/sh\necho changed\n');
    sh(c.dir, 'add', '-A');
    const patch2 = sh(c.dir, 'diff', '--cached', '--binary', '--no-color');
    expect((await validatePatch(c.dir, sha2, patch2, rules())).ok).toBe(true);
  });
});
