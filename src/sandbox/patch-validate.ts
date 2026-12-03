import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyPatch, cloneAt, git } from '../util/git.js';
import { matchesAny } from '../util/glob.js';
import { judgeLibrary, indexLibrary, type UiConfig } from '../design/library.js';
import { DEFAULT_DEPENDENCY_PATHS } from './dependency-files.js';
import { screenAddedLines, secretRejection } from './secret-screen.js';

export interface PatchRules {
  maxBytes: number;
  maxFiles: number;
  protectedPaths: string[];
  allowedPaths: string[];
  /** Dependency manifests and lock files, for every ecosystem. Defaults to the built-in list. */
  dependencyPaths?: string[];
  /** Off unless a person allows it: a changed dependency is a decision for a person. */
  allowDependencyChanges?: boolean;
  /** On unless turned off: a package.json whose only change is in `scripts` is not a dependency change (see scriptOnlyEdit). */
  allowScriptEdits?: boolean;
  /** Extra package.json fields a dependency-changing patch may touch (see config `patch.allowManifestFields`). */
  allowManifestFields?: string[];
  /** A repo with a component library: a new component needs a story and a test, and may not repeat an existing one. */
  ui?: UiConfig;
  /** The folder the factory itself adds evidence to (`evidence.dir`). An agent's patch may never touch it, whether or not evidence is on. */
  evidenceDir?: string;
}

export interface PatchVerdict {
  ok: boolean;
  errors: string[];
  files: string[];
  /** The patch as git re-emits it after applying. This, not the agent's text, is what gets pushed. */
  canonicalPatch: string;
}

const DEPENDENCY_FIELDS = new Set(['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'overrides', 'resolutions', 'version']);

/** Top-level package.json fields that differ between base and the patched index, other than dependency fields. */
export async function manifestFieldsChangedOutsideDependencies(work: string, baseSha: string, path: string): Promise<string[]> {
  const read = async (ref: string): Promise<Record<string, unknown> | null> => {
    try {
      return JSON.parse(await git(work, ['show', ref])) as Record<string, unknown>;
    } catch {
      return null;
    }
  };
  const before = await read(`${baseSha}:${path}`);
  const after = await read(`:${path}`);
  if (!after) return ['(the file is not valid JSON)'];
  if (!before) return ['(a new package.json)'];
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed = [...keys].filter((k) => !DEPENDENCY_FIELDS.has(k) && JSON.stringify(before[k]) !== JSON.stringify(after[k]));
  // pnpm keeps its overrides under a `pnpm` key; only that part of it is a dependency field.
  const pnpmBefore = { ...(before.pnpm as object | undefined) } as Record<string, unknown>;
  const pnpmAfter = { ...(after.pnpm as object | undefined) } as Record<string, unknown>;
  delete pnpmBefore.overrides;
  delete pnpmAfter.overrides;
  const i = changed.indexOf('pnpm');
  if (i >= 0 && JSON.stringify(pnpmBefore) === JSON.stringify(pnpmAfter)) changed.splice(i, 1);
  return changed;
}

/** Scripts npm runs by itself when something is installed, packed or published. An agent never adds or changes these. */
const LIFECYCLE_SCRIPTS = new Set([
  'preinstall', 'install', 'postinstall', 'preuninstall', 'uninstall', 'postuninstall',
  'prepare', 'preprepare', 'postprepare', 'prepublish', 'prepublishOnly', 'publish', 'prepack', 'postpack',
  'dependencies', 'preshrinkwrap', 'shrinkwrap', 'postshrinkwrap',
]);

/** A script body that fetches from the network, pipes into a shell, or runs a package nobody pinned. */
const RISKY_SCRIPT = /\b(curl|wget|nc|ncat|ssh|scp|ftp|telnet)\b|https?:\/\/|\|\s*(ba|z|da)?sh\b|\b(ba|z|da)?sh\s+-c\b|\beval\b|\b(npx|bunx)\b|\b(pnpm|yarn)\s+dlx\b|\bnpm\s+(exec|x)\b|base64\s+(-d|--decode)/i;

/**
 * Whether a patched package.json differs from its base only in the `scripts` block, and the scripts that were added or changed are
 * plain: no install, publish or pack hook, and no body that fetches from the network or runs an unpinned package. Returns the
 * reasons it is not (empty means it is a harmless script edit). A new package.json, an unreadable one and any other changed field fail.
 */
export async function scriptOnlyEditProblems(work: string, baseSha: string, path: string): Promise<string[]> {
  const read = async (ref: string): Promise<Record<string, unknown> | null> => {
    try {
      return JSON.parse(await git(work, ['show', ref])) as Record<string, unknown>;
    } catch {
      return null;
    }
  };
  const before = await read(`${baseSha}:${path}`);
  const after = await read(`:${path}`);
  if (!after) return ['the file is not valid JSON'];
  if (!before) return ['a new package.json'];
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const other = [...keys].filter((k) => k !== 'scripts' && JSON.stringify(before[k]) !== JSON.stringify(after[k]));
  if (other.length > 0) return [`it changes ${other.join(', ')}, not only scripts`];
  return scriptDiffProblems(before, after);
}

/** The scripts that differ between two manifests, and why any of them is not plain (an install, publish or pack hook, or a risky body). */
export function scriptDiffProblems(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const b = (before.scripts && typeof before.scripts === 'object' ? before.scripts : {}) as Record<string, unknown>;
  const a = (after.scripts && typeof after.scripts === 'object' ? after.scripts : {}) as Record<string, unknown>;
  const problems: string[] = [];
  for (const name of new Set([...Object.keys(b), ...Object.keys(a)])) {
    if (JSON.stringify(b[name]) === JSON.stringify(a[name])) continue;
    if (LIFECYCLE_SCRIPTS.has(name)) problems.push(`the ${name} script runs by itself at install or publish time`);
    else if (name in a && (typeof a[name] !== 'string' || RISKY_SCRIPT.test(a[name] as string))) problems.push(`the ${name} script fetches from the network, pipes into a shell or runs an unpinned package`);
  }
  return problems;
}

/**
 * A patch from an agent is untrusted data. It is applied in a scratch clone
 * and judged by what git says actually changed, never by parsing its text.
 */
export async function validatePatch(source: string, baseSha: string, patch: string, rules: PatchRules): Promise<PatchVerdict> {
  const fail = (...errors: string[]): PatchVerdict => ({ ok: false, errors, files: [], canonicalPatch: '' });
  if (patch.trim() === '') return fail('patch is empty');
  const bytes = Buffer.byteLength(patch);
  if (bytes > rules.maxBytes) return fail(`patch is ${bytes} bytes; the limit is ${rules.maxBytes}`);

  const work = mkdtempSync(join(tmpdir(), 'factory-validate-'));
  try {
    await cloneAt(source, baseSha, work);
    const libraryBefore = rules.ui ? indexLibrary(work, rules.ui) : [];
    const applied = await applyPatch(work, patch);
    if (!applied.ok) return fail(`patch does not apply to ${baseSha.slice(0, 8)}: ${applied.error.slice(0, 500)}`);

    // --raw gives the real modes and paths: ":oldmode newmode oldsha newsha status\0path\0"
    const raw = await git(work, ['diff', '--cached', '--raw', '--no-renames', '-z', baseSha]);
    const parts = raw.split('\0').filter(Boolean);
    const errors: string[] = [];
    const files: string[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const meta = parts[i]!.split(' ');
      const path = parts[i + 1]!;
      const newMode = meta[1] ?? '';
      files.push(path);
      if (path.startsWith('.git/') || path.split('/').includes('..')) errors.push(`illegal path: ${path}`);
      // A newline, tab or other control character in a name has no honest use in a repo and is how a path slips past a pattern.
      if ([...path].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) errors.push(`path contains a control character: ${JSON.stringify(path)}`);
      if (newMode === '120000') errors.push(`symlinks are not allowed: ${path}`);
      if (newMode === '160000') errors.push(`submodules are not allowed: ${path}`);
      // Becoming executable is how a data file turns into something a hook or a build step can run. It is allowed only for a
      // script that sits where scripts belong; a file that was already executable can keep being edited.
      const oldMode = (meta[0] ?? '').replace(/^:/, '');
      if (newMode === '100755' && oldMode !== '100755' && !/(^|\/)(scripts|bin)\//.test(path)) errors.push(`the patch makes a file executable outside scripts/ and bin/: ${path}`);
      if (matchesAny(path, rules.protectedPaths)) errors.push(`protected path (CI or build definition): ${path}`);
      // The evidence folder is written by the factory's own publish step. A path in it, in any spelling git reports, is refused.
      const evDir = (rules.evidenceDir ?? 'factory-evidence').replace(/^\/+|\/+$/g, '');
      if (evDir && (path === evDir || path.startsWith(`${evDir}/`) || path.toLowerCase().startsWith(`${evDir.toLowerCase()}/`))) {
        errors.push(`protected path (the factory's evidence folder, written only by the factory): ${path}`);
      }
      if (!rules.allowDependencyChanges && matchesAny(path, rules.dependencyPaths ?? DEFAULT_DEPENDENCY_PATHS)) {
        // A package.json that changes only its plain scripts is not a dependency change. Anything else in a dependency file is.
        const isManifest = path === 'package.json' || path.endsWith('/package.json');
        const scriptProblems = isManifest && rules.allowScriptEdits !== false ? await scriptOnlyEditProblems(work, baseSha, path) : ['not a script edit'];
        if (!isManifest || rules.allowScriptEdits === false) {
          errors.push(`dependency or lock file (changing dependencies needs an explicit allowance): ${path}`);
        } else if (scriptProblems.length > 0) {
          errors.push(`dependency or lock file (changing dependencies needs an explicit allowance): ${path}; only a change to plain scripts is accepted here, and this one is not (${scriptProblems.join('; ')})`);
        }
      }
      if (!matchesAny(path, rules.allowedPaths)) errors.push(`path is outside the allowed scope: ${path}`);
    }
    // A bump is allowed to change a manifest, but only its dependency fields: `scripts` (install hooks), `bin`, `main` and the
    // like run or ship code, and a version bump is not a reason to touch them.
    if (rules.allowDependencyChanges) {
      for (const path of files.filter((f) => f === 'package.json' || f.endsWith('/package.json'))) {
        let outside = await manifestFieldsChangedOutsideDependencies(work, baseSha, path);
        const extra = new Set(rules.allowManifestFields ?? []);
        if (extra.has('scripts') && outside.includes('scripts')) {
          // Scripts may change, but never into an install or publish hook or a script that fetches code.
          const [bs, as] = await Promise.all([git(work, ['show', `${baseSha}:${path}`]), git(work, ['show', `:${path}`])]);
          const bad = scriptDiffProblems(JSON.parse(bs) as Record<string, unknown>, JSON.parse(as) as Record<string, unknown>);
          if (bad.length > 0) errors.push(`${path}: ${bad.join('; ')}`);
        }
        outside = outside.filter((f) => !extra.has(f));
        if (outside.length > 0) errors.push(`${path}: a dependency change may only touch dependency fields, not ${outside.join(', ')}`);
      }
    }
    if (files.length === 0) errors.push('patch changes nothing');
    if (files.length > rules.maxFiles) errors.push(`patch touches ${files.length} files; the limit is ${rules.maxFiles}`);

    const numstat = await git(work, ['diff', '--cached', '--numstat', '--no-renames', baseSha]);
    for (const line of numstat.split('\n').filter(Boolean)) {
      const [added, removed, path] = line.split('\t');
      if (added === '-' && removed === '-') errors.push(`binary files are not allowed: ${path}`);
    }

    // A credential-shaped string in an added line is rejected by kind and file; the text itself is never repeated. Removed lines are not screened.
    const added = await git(work, ['diff', '--cached', '--no-color', '--no-renames', '-U0', baseSha]);
    errors.push(...screenAddedLines(added).map(secretRejection));

    if (rules.ui) errors.push(...judgeLibrary(libraryBefore, indexLibrary(work, rules.ui), rules.ui));
    if (errors.length > 0) return { ok: false, errors, files, canonicalPatch: '' };
    const canonicalPatch = await git(work, ['diff', '--cached', '--binary', '--no-color', baseSha]);
    return { ok: true, errors: [], files, canonicalPatch };
  } catch (err) {
    // Git's output was longer than the capture limit. A diff cut part way would be screened and accepted as if it were whole.
    if (/refusing to use a partial result/.test(String(err))) return fail('the patch is too large to read in full, so it cannot be checked');
    throw err;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
