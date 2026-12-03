import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** One part of a repo that has its own dependency manifest, and so its own vulnerability scan. */
export interface ScanTarget {
  /** Folder relative to the repo root; `.` for the root. */
  path: string;
  ecosystem: 'node' | 'python' | 'go' | 'rust' | 'unknown';
  /** Set when the target was found but cannot be scanned as it stands (for example a package.json with no lock file). */
  unsupported?: string;
  /** From the repo's own configuration: replaces the scanner's commands. */
  commands?: string[];
}

export const targetLabel = (t: { path: string; ecosystem: string }): string => `${t.path} (${t.ecosystem})`;

/** Folders never searched: installed packages, build output, caches, and places that hold sample projects, not the repo's own. */
const SKIP = new Set(['node_modules', '.venv', 'venv', 'env', 'vendor', '.git', 'dist', 'build', '.next', '.nuxt', '__pycache__', 'target', 'site-packages', '.tox', 'coverage', 'test', 'tests', '__tests__', 'fixtures', 'examples', 'example', 'docs', 'e2e']);
const MAX_DEPTH = 3;

const NODE_LOCKS = ['pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock'];
const hasPythonManifest = (files: string[]): boolean => files.some((f) => /^requirements.*\.txt$/.test(f)) || ['pyproject.toml', 'Pipfile', 'poetry.lock', 'uv.lock'].some((f) => files.includes(f));

/**
 * Finds the package manifests in a checkout. Each folder with one is a target, in the ecosystem the manifest belongs to. A
 * package.json with no lock file next to it is reported as a target that cannot be scanned (an audit needs a lock file), unless
 * a folder above it already has a node lock file: that is a workspace member, covered by the parent's scan. Sorted by path.
 */
export function discoverTargets(dir: string): ScanTarget[] {
  const out: ScanTarget[] = [];
  const walk = (rel: string, depth: number, nodeCovered: boolean): void => {
    let entries: { name: string; isDirectory: boolean }[];
    try {
      entries = readdirSync(join(dir, rel), { withFileTypes: true }).map((e) => ({ name: e.name, isDirectory: e.isDirectory() }));
    } catch {
      return;
    }
    const files = entries.filter((e) => !e.isDirectory).map((e) => e.name);
    const path = rel === '' ? '.' : rel;
    let covered = nodeCovered;
    if (files.includes('package.json')) {
      if (NODE_LOCKS.some((l) => files.includes(l))) {
        out.push({ path, ecosystem: 'node' });
        covered = true;
      } else if (!nodeCovered) {
        out.push({ path, ecosystem: 'node', unsupported: 'there is no lock file next to package.json, and an audit needs one' });
      }
    }
    if (hasPythonManifest(files)) out.push({ path, ecosystem: 'python' });
    if (files.includes('go.mod')) out.push({ path, ecosystem: 'go' });
    if (files.includes('Cargo.toml')) out.push({ path, ecosystem: 'rust', unsupported: 'no vulnerability scanner is wired up for rust repos yet' });
    if (depth >= MAX_DEPTH) return;
    for (const e of entries.filter((x) => x.isDirectory && !SKIP.has(x.name) && !x.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name))) {
      walk(rel === '' ? e.name : `${rel}/${e.name}`, depth + 1, covered);
    }
  };
  if (existsSync(dir)) walk('', 0, false);
  return out.sort((a, b) => a.path.localeCompare(b.path) || a.ecosystem.localeCompare(b.ecosystem));
}
