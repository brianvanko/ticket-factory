import { git } from '../util/git.js';
import { gateConfigChanges, type ChangedFile, type ManifestPair } from './gate-config.js';
import type { Flag } from './evidence.js';

/**
 * Reads, from git, what `gateConfigChanges` needs for one repo's change: its changed files (with a file's own diff text only for the
 * shared config files, where the diff decides whether a change matters) and each changed package.json before and after. Read from the
 * commits, never from an agent's claim. A manifest that cannot be read as JSON on a side counts as absent on that side.
 */
const NEEDS_PATCH = /^(setup\.cfg|pyproject\.toml|tsconfig[^/]*\.json)$/;
const base = (p: string): string => p.split('/').pop() ?? p;

async function readJson(dir: string, sha: string, path: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await git(dir, ['show', `${sha}:${path}`]));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function gateConfigFlagsFor(repo: string, dir: string, baseSha: string, headSha: string, files: { status: string; path: string }[]): Promise<Flag[]> {
  const diffFiles: ChangedFile[] = [];
  const manifests: ManifestPair[] = [];
  for (const f of files) {
    const name = base(f.path);
    diffFiles.push({ repo, path: f.path, ...(NEEDS_PATCH.test(name) && f.status !== 'D' ? { patch: await git(dir, ['diff', baseSha, headSha, '--', f.path]) } : {}) });
    if (name === 'package.json') {
      manifests.push({ repo, path: f.path, before: await readJson(dir, baseSha, f.path), after: f.status === 'D' ? null : await readJson(dir, headSha, f.path) });
    }
  }
  return gateConfigChanges(diffFiles, manifests);
}
