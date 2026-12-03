import type { Flag } from './evidence.js';

/**
 * A patch can make a check pass by changing what the check runs: a `test` script that becomes `true`, a test config that stops
 * collecting files. The plane runs the repo's own commands, so it cannot tell. This module spots that kind of edit from the patch
 * alone, so a person reads that part of the diff first. It is advisory: it flags the gate and never fails it.
 */
export const GATE_CONFIG_FLAG = 'gate-config-changed';

/** package.json scripts that decide what the checks run. Changing or removing one is flagged; adding one is normal. */
export const GATE_SCRIPTS = ['test', 'lint', 'build', 'typecheck', 'check'] as const;

/** A file the patch changed. `patch` is that file's own diff text when the caller has it; it is only needed for the shared config files. */
export interface ChangedFile {
  repo?: string;
  path: string;
  patch?: string;
}

/** A package.json before and after the patch (null when absent on that side). */
export interface ManifestPair {
  repo?: string;
  path: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

const base = (p: string): string => p.replace(/\\/g, '/').split('/').pop() ?? p;

/** Files whose whole job is to configure a test runner. Any change to one is flagged. */
const TEST_CONFIG = [/^(vitest|jest|playwright)\.config\.[cm]?[jt]s$/, /^(vitest|jest)\.config\.json$/, /^pytest\.ini$/, /^tox\.ini$/, /^conftest\.py$/];

const scripts = (m: Record<string, unknown> | null): Record<string, unknown> => (m && typeof m.scripts === 'object' && m.scripts !== null ? (m.scripts as Record<string, unknown>) : {});

const flag = (repo: string | undefined, file: string, what: string): Flag => ({
  kind: GATE_CONFIG_FLAG,
  ...(repo ? { repo } : {}),
  file,
  detail: `The change edits ${what} which controls what the checks run; read that part of the diff first.`,
});

/** The added or removed lines of a unified diff for one file, joined. Header lines are left out. */
const changedLines = (patch: string): string =>
  patch
    .split('\n')
    .filter((l) => (l.startsWith('+') || l.startsWith('-')) && !l.startsWith('+++') && !l.startsWith('---'))
    .join('\n');

export function gateConfigChanges(diffFiles: ChangedFile[], manifests: ManifestPair[]): Flag[] {
  const out: Flag[] = [];
  for (const m of manifests) {
    const b = scripts(m.before);
    const a = scripts(m.after);
    for (const name of GATE_SCRIPTS) {
      // Only a script that existed before can be weakened. A new one is how a repo gets its first check.
      if (name in b && JSON.stringify(b[name]) !== JSON.stringify(a[name])) {
        out.push(flag(m.repo, m.path, name in a ? `the "${name}" script in ${m.path}` : `the "${name}" script in ${m.path} (it was removed)`));
      }
    }
  }
  for (const f of diffFiles) {
    const name = base(f.path);
    if (TEST_CONFIG.some((r) => r.test(name))) {
      out.push(flag(f.repo, f.path, f.path));
      continue;
    }
    // Shared files are flagged only when the diff itself touches the test or include settings, so a dependency bump in them is not noise.
    if (!f.patch) continue;
    const lines = changedLines(f.patch);
    if (name === 'setup.cfg' && /\[tool:pytest\]/.test(f.patch)) out.push(flag(f.repo, f.path, `the [tool:pytest] section of ${f.path}`));
    else if (name === 'pyproject.toml' && /\[tool\.pytest/.test(f.patch)) out.push(flag(f.repo, f.path, `the [tool.pytest] section of ${f.path}`));
    else if (/^tsconfig.*\.json$/.test(name) && /"(include|exclude|files)"/.test(lines)) out.push(flag(f.repo, f.path, `the include or exclude list in ${f.path}`));
  }
  return out;
}
