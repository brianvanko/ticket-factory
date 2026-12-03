import { spawnSync } from 'node:child_process';

/** Folders that are ignored on purpose and are never imported as code. */
const NOT_CODE = new Set(['node_modules', 'venv', 'env', 'dist', 'build', 'coverage', 'data', 'logs', 'log', 'tmp', 'temp', 'cache', 'out', 'target', 'vendor', 'storage', 'uploads', 'backups', 'reports']);

export interface LocalOnlyReference {
  /** A top-level folder that git ignores but that exists in the checkout. */
  dir: string;
  /** Tracked files that import it, as `path:line`. At most three. */
  hits: string[];
}

const git = (repo: string, args: string[]): string => {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  return r.status === 0 || r.status === 1 ? r.stdout : '';
};

/**
 * Code that only exists in the owner's own checkout: a folder in `.gitignore` that tracked files import. The factory, CI and any
 * deployment get the repository, not the folder, so the import fails everywhere except on the owner's machine. This is how the
 * a scheduled job in a real repo failed for months (`archive/` was ignored and imported). It reads the checkout and never changes it.
 */
export function findLocalOnlyReferences(repoPath: string): LocalOnlyReference[] {
  const ignored = git(repoPath, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory'])
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^[A-Za-z_][A-Za-z0-9_]*\/$/.test(l))
    .map((l) => l.slice(0, -1))
    .filter((d) => !NOT_CODE.has(d));
  const out: LocalOnlyReference[] = [];
  for (const dir of ignored) {
    const pattern = `^[[:space:]]*(from|import)[[:space:]]+${dir}([.[:space:]]|$)|require\\(['"]\\.{1,2}/${dir}[/'"]|from ['"]\\.{1,2}/${dir}[/'"]`;
    const hits = git(repoPath, ['grep', '-n', '-E', pattern, '--', '*.py', '*.js', '*.mjs', '*.cjs', '*.ts', '*.tsx'])
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split(':').slice(0, 2).join(':'))
      .slice(0, 3);
    if (hits.length > 0) out.push({ dir, hits });
  }
  return out;
}
