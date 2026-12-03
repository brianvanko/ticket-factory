import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SKIP = new Set(['node_modules', 'dist', '.next', 'next-env.d.ts', 'tsconfig.tsbuildinfo']);
const DATE = '2026-11-01T12:00:00Z';
const ENV = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Fixture Author',
  GIT_AUTHOR_EMAIL: 'fixtures@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture Author',
  GIT_COMMITTER_EMAIL: 'fixtures@example.invalid',
  GIT_AUTHOR_DATE: DATE,
  GIT_COMMITTER_DATE: DATE,
};

export const FIXTURE_REPOS = ['api', 'web', 'pylib', 'golib', 'rustlib'] as const;

export interface Variant {
  layers: string[];
  repos: string[];
  note: string;
}

export function variants(): Record<string, Variant> {
  return JSON.parse(readFileSync(join(HERE, 'variants', 'variants.json'), 'utf8')) as Record<string, Variant>;
}

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' });

/**
 * Builds the fixture git repos under `outDir`. In each repo `main` is the
 * buggy base commit and every variant is a branch `variant/<name>` on top of it.
 * Commit dates are fixed, so the SHAs are the same on every build.
 */
export function buildFixtures(outDir: string): Record<string, string> {
  const shas: Record<string, string> = {};
  for (const repo of FIXTURE_REPOS) {
    const dest = join(outDir, repo);
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest, { recursive: true });
    cpSync(join(HERE, repo), dest, { recursive: true, filter: (src) => !SKIP.has(basename(src)) });
    git(dest, 'init', '-q', '-b', 'main');
    git(dest, 'add', '-A');
    git(dest, 'commit', '-q', '-m', 'Release 1.0.0');
    shas[repo] = git(dest, 'rev-parse', 'HEAD').trim();
    for (const [name, variant] of Object.entries(variants())) {
      if (!variant.repos.includes(repo)) continue;
      git(dest, 'checkout', '-q', '-b', `variant/${name}`, 'main');
      for (const layer of variant.layers) {
        const overlay = join(HERE, 'variants', layer, repo);
        if (existsSync(overlay)) cpSync(overlay, dest, { recursive: true });
      }
      git(dest, 'add', '-A');
      git(dest, 'commit', '-q', '-m', `${name}: BUG-1`);
    }
    git(dest, 'checkout', '-q', 'main');
  }
  return shas;
}

/** The variant as a patch against `main`, or null if it does not touch this repo. */
export function variantPatch(fixturesDir: string, repo: string, name: string): string | null {
  if (!variants()[name]?.repos.includes(repo)) return null;
  return git(join(fixturesDir, repo), 'diff', '--binary', '--no-color', 'main', `variant/${name}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = resolve(process.argv[2] ?? join(HERE, '..', '.factory', 'fixtures'));
  const shas = buildFixtures(out);
  for (const [repo, sha] of Object.entries(shas)) console.log(`${repo}: ${join(out, repo)} main=${sha.slice(0, 12)}`);
}
