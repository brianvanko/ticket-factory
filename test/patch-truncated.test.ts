import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { validatePatch } from '../src/sandbox/patch-validate.js';

const sh = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', maxBuffer: 200 * 1024 * 1024 });

describe('a patch too large to read in full', () => {
  it('is refused, never screened or accepted from a cut-off diff', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trunc-'));
    sh(dir, 'init', '-q');
    writeFileSync(join(dir, 'README.md'), 'hello\n');
    sh(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '-A');
    sh(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'base');
    const sha = sh(dir, 'rev-parse', 'HEAD').trim();
    // Over 8 MB of plain lines, with a size limit high enough that the byte check does not stop it first.
    writeFileSync(join(dir, 'big.txt'), 'some ordinary words here\n'.repeat(400_000));
    sh(dir, 'add', '-A');
    const patch = sh(dir, 'diff', '--cached', '--binary', '--no-color');
    expect(patch.length).toBeGreaterThan(8 * 1024 * 1024);
    const v = await validatePatch(dir, sha, patch, { maxBytes: 50 * 1024 * 1024, maxFiles: 20, protectedPaths: [], allowedPaths: ['**'] });
    expect(v.ok).toBe(false);
    expect(v.errors.join(' ')).toMatch(/too large to read in full/);
  }, 60_000);
});
