import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { validatePatch, type PatchRules } from '../src/sandbox/patch-validate.js';
import { globToRegExp, matchesAny } from '../src/util/glob.js';

const sh = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });

/** A repo with one file at HEAD, and the patch git makes when `path` is added with some text. */
function patchAdding(path: string) {
  const dir = mkdtempSync(join(tmpdir(), 'ctl-'));
  sh(dir, 'init', '-q');
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  sh(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '-A');
  sh(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'base');
  const sha = sh(dir, 'rev-parse', 'HEAD').trim();
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), 'x\n');
  sh(dir, 'add', '-A');
  return { dir, sha, patch: sh(dir, 'diff', '--cached', '--binary', '--no-color') };
}

const rules = (over: Partial<PatchRules> = {}): PatchRules => ({ maxBytes: 100000, maxFiles: 20, protectedPaths: ['.github/**', 'Dockerfile', 'fly.toml', 'deploy/**', '**/migrations/**'], allowedPaths: ['**'], ...over });

describe('a glob matches a path that contains a newline', () => {
  it('lets ** and * cross it, so a protected glob still protects', () => {
    expect(globToRegExp('.github/**').test('.github/workflows/evil\n.ts')).toBe(true);
    expect(globToRegExp('deploy/**').test('deploy/x\ny')).toBe(true);
    expect(matchesAny('a/migrations/x\n1.sql', ['**/migrations/**'])).toBe(true);
    expect(globToRegExp('*').test('Dockerfile\n')).toBe(true);
  });
});

describe('a patch path with a control character', () => {
  const paths = ['.github/workflows/evil\n.ts', 'deploy/x\ny', 'notes\tone.md', 'a\u0001b.txt', 'a\u007fb.txt'];
  for (const path of paths) {
    it(`is refused: ${JSON.stringify(path)}`, async () => {
      const { dir, sha, patch } = patchAdding(path);
      const v = await validatePatch(dir, sha, patch, rules({ allowedPaths: ['**/*.ts', '**/*.txt', '**/*.md', 'deploy/**'] }));
      expect(v.ok).toBe(false);
      expect(v.errors.join(' ')).toMatch(/control character/);
    });
  }

  it('is refused whatever the allowed scope says', async () => {
    const { dir, sha, patch } = patchAdding('Dockerfile\n');
    const v = await validatePatch(dir, sha, patch, rules({ allowedPaths: ['*'] }));
    expect(v.ok).toBe(false);
  });

  it('does not touch an ordinary path', async () => {
    const { dir, sha, patch } = patchAdding('src/ok.ts');
    expect((await validatePatch(dir, sha, patch, rules())).ok).toBe(true);
  });
});
