import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROTECTED_FLOOR } from '../src/config.js';
import { validatePatch } from '../src/sandbox/patch-validate.js';
import { DEFAULT_DEPENDENCY_PATHS } from '../src/sandbox/dependency-files.js';
import { matchesAny } from '../src/util/glob.js';

/**
 * Files that run code when something is installed or committed, or that define how a container is built. An agent must not
 * change them whatever the workspace allows, so they sit on the protected floor that no workspace can remove.
 */
describe('files that run at install or commit time are on the protected floor', () => {
  const executable = [
    '.pnpmfile.cjs',
    'apps/web/.pnpmfile.cjs',
    '.yarn/releases/yarn-4.1.0.cjs',
    '.yarn/plugins/@yarnpkg/plugin-x.cjs',
    'bunfig.toml',
    '.husky/pre-commit',
    'web/.husky/commit-msg',
    'Containerfile',
    'Containerfile.prod',
    'api/Containerfile',
    'Makefile',
    'services/api/Makefile',
    'GNUmakefile',
  ];
  for (const path of executable) {
    it(`protects ${path}`, () => {
      expect(matchesAny(path, PROTECTED_FLOOR)).toBe(true);
    });
  }

  it('does not protect ordinary files with similar names', () => {
    for (const path of ['src/makefile-parser.ts', 'docs/husky.md', 'src/Containerfiles.ts', 'src/app.ts', 'README.md']) {
      expect(matchesAny(path, PROTECTED_FLOOR), path).toBe(false);
    }
  });
});

describe('a workspace that allows dependency changes still cannot change an install-time file', () => {
  const sh = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  const patchAdding = (path: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'inst-'));
    sh(dir, 'init', '-q');
    writeFileSync(join(dir, 'README.md'), 'hello\n');
    sh(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '-A');
    sh(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'base');
    const sha = sh(dir, 'rev-parse', 'HEAD').trim();
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), 'module.exports = {};\n');
    sh(dir, 'add', '-A');
    return { dir, sha, patch: sh(dir, 'diff', '--cached', '--binary', '--no-color') };
  };
  for (const path of ['.pnpmfile.cjs', '.husky/pre-commit', 'bunfig.toml', 'Makefile']) {
    it(`refuses ${path} even with allowDependencyChanges`, async () => {
      const { dir, sha, patch } = patchAdding(path);
      const v = await validatePatch(dir, sha, patch, { maxBytes: 100000, maxFiles: 20, protectedPaths: PROTECTED_FLOOR, allowedPaths: ['**'], allowDependencyChanges: true });
      expect(v.ok).toBe(false);
      expect(v.errors.join(' ')).toMatch(/protected path/);
    });
  }
});

describe('manifest-like files are dependency files', () => {
  const manifests = ['requirements/base.txt', 'api/requirements/dev.txt', 'requirements/prod/extra.in', 'requirements-dev.txt', 'constraints.txt', 'constraints/prod.txt'];
  for (const path of manifests) {
    it(`treats ${path} as a dependency file`, () => {
      expect(matchesAny(path, DEFAULT_DEPENDENCY_PATHS)).toBe(true);
    });
  }
});
