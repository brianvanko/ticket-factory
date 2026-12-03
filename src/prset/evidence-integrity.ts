import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../util/git.js';

/** One line of `git diff --raw`: what changed between two commits, with the real modes. */
export interface RawChange {
  status: string;
  oldMode: string;
  newMode: string;
  path: string;
}

export interface IntegrityVerdict {
  ok: boolean;
  /** Why the head is not the verified commit plus evidence. Empty when it is. */
  reasons: string[];
}

/** A folder name from config, without slashes at the ends. Anything that is not a plain relative path is refused. */
export function normaliseEvidenceDir(dir: string): string {
  const d = dir.replace(/^\/+|\/+$/g, '');
  if (!d || d.split('/').some((s) => s === '' || s === '.' || s === '..' || s.toLowerCase() === '.git') || d.includes('\\')) {
    throw new Error(`evidence.dir "${dir}" is not a plain relative folder name`);
  }
  return d;
}

/** Whether a changed path is a plain file path inside the evidence folder: no `..`, no backslash, no `.git`, nothing outside `dir/`. */
export function insideEvidenceDir(path: string, dir: string): boolean {
  const d = normaliseEvidenceDir(dir);
  if (path.includes('\\') || path.startsWith('/') || path.includes('\0')) return false;
  const parts = path.split('/');
  if (parts.some((s) => s === '' || s === '.' || s === '..' || s.toLowerCase() === '.git')) return false;
  // `dir/` as a prefix of whole components: `factory-evidence-x/a` and `a/factory-evidence/b` are both outside.
  return path.startsWith(`${d}/`) && parts.length > d.split('/').length;
}

/**
 * The rules, on the list of changes between the verified commit and the PR head: every change adds, edits or deletes a regular
 * file (mode 100644) inside the evidence folder. A symlink, a submodule, an executable, a rename that leaves the folder, or any
 * path outside it means the head holds something the plane did not verify.
 */
export function evidenceOnlyProblems(changes: RawChange[], dir: string): string[] {
  const problems: string[] = [];
  for (const c of changes) {
    if (!/^[AMD]$/.test(c.status)) problems.push(`${c.path}: change of kind ${c.status} (only added, modified or deleted files are evidence)`);
    else if (!insideEvidenceDir(c.path, dir)) problems.push(`${c.path}: outside ${dir}/`);
    else if ((c.status !== 'D' && c.newMode !== '100644') || (c.status !== 'A' && c.oldMode !== '100644')) {
      problems.push(`${c.path}: not a regular file (mode ${c.status === 'D' ? c.oldMode : c.newMode})`);
    }
  }
  return problems;
}

export function parseRaw(raw: string): RawChange[] {
  const parts = raw.split('\0').filter(Boolean);
  const out: RawChange[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    // ":oldmode newmode oldsha newsha status"
    const meta = parts[i]!.replace(/^:/, '').split(' ');
    out.push({ oldMode: meta[0] ?? '', newMode: meta[1] ?? '', status: (meta[4] ?? '').charAt(0), path: parts[i + 1]! });
  }
  return out;
}

/**
 * Whether `head` is the commit the plane verified, or a descendant that differs from it ONLY inside the evidence folder. The
 * answer comes from git (the commit graph and the real tree difference), never from a patch or a description. Any other
 * difference, a head that does not descend from the verified commit, or a folder that is a symlink says no, so evidence
 * recorded for the verified commit is never carried over to code it was not recorded for.
 */
export async function verifiedOrEvidenceOnly(source: string, verified: string, head: string, dir: string): Promise<IntegrityVerdict> {
  if (verified === head) return { ok: true, reasons: [] };
  let d: string;
  try {
    d = normaliseEvidenceDir(dir);
  } catch (err) {
    return { ok: false, reasons: [(err as Error).message] };
  }
  const work = mkdtempSync(join(tmpdir(), 'factory-integrity-'));
  try {
    await git(work, ['init', '-q']);
    await git(work, ['remote', 'add', 'origin', source]);
    const fetch = (sha: string, depth: number) => git(work, ['-c', 'uploadpack.allowAnySHA1InWant=true', 'fetch', '-q', '--no-tags', `--depth=${depth}`, 'origin', sha]);
    try {
      await fetch(head, 50);
    } catch {
      return { ok: false, reasons: [`the head ${head.slice(0, 8)} could not be read from the host`] };
    }
    const has = (sha: string) => git(work, ['cat-file', '-e', `${sha}^{commit}`]).then(() => true, () => false);
    if (!(await has(verified))) await fetch(verified, 50).catch(() => undefined);
    if (!(await has(verified))) return { ok: false, reasons: [`the verified commit ${verified.slice(0, 8)} is not in the history of ${head.slice(0, 8)}`] };
    const ancestor = await git(work, ['merge-base', '--is-ancestor', verified, head]).then(() => true, () => false);
    if (!ancestor) return { ok: false, reasons: [`${head.slice(0, 8)} does not descend from the verified commit ${verified.slice(0, 8)}`] };

    const reasons = evidenceOnlyProblems(parseRaw(await git(work, ['diff', '--raw', '--no-renames', '-z', verified, head])), d);
    // The folder itself must be a plain directory in the head, never a symlink that points somewhere else.
    const tree = (await git(work, ['ls-tree', head, '--', d])).trim();
    if (tree && !tree.startsWith('040000 tree')) reasons.push(`${d} is not a plain folder in ${head.slice(0, 8)}`);
    return { ok: reasons.length === 0, reasons };
  } catch (err) {
    return { ok: false, reasons: [`the commits could not be compared: ${(err as Error).message.slice(0, 200)}`] };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
