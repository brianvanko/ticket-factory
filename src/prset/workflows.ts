import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

/** The branch a flagged candidate goes to, for the sample name the check uses. */
const SAMPLE_BRANCH = 'factory/flagged/EXAMPLE-1';

/** A GitHub Actions branch pattern as a regular expression: `*` stays inside one path segment, `**` crosses them. */
function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i++;
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === 'string' ? [v] : []);

/**
 * Would a workflow's `push` trigger run on a branch under `factory/flagged/`? That is where a candidate whose proof is
 * incomplete is published; a repo's own privileged push workflows should not run for it. A `push` with no branch filter
 * runs for every branch; with `branches` it runs if a pattern matches; with `branches-ignore` it runs unless one does.
 * A `push` filtered by `tags` alone does not run for branches.
 */
export function pushRunsOnFlaggedBranches(workflowYaml: string): boolean {
  let doc: { on?: unknown; true?: unknown } | null;
  try {
    doc = parse(workflowYaml) as { on?: unknown; true?: unknown } | null;
  } catch {
    return false;
  }
  // YAML 1.1 readers turn a bare `on` key into `true`; the yaml package keeps the string, but allow both.
  const on = doc?.on ?? doc?.true;
  if (on === 'push') return true;
  if (Array.isArray(on)) return on.includes('push');
  if (typeof on !== 'object' || on === null || !('push' in on)) return false;
  const push = (on as { push?: { branches?: unknown; 'branches-ignore'?: unknown; tags?: unknown } | null }).push;
  if (!push) return true;
  const branches = asList(push.branches);
  const ignore = asList(push['branches-ignore']);
  if (branches.length > 0) return branches.some((b) => globToRegExp(b).test(SAMPLE_BRANCH));
  if (ignore.length > 0) return !ignore.some((b) => globToRegExp(b).test(SAMPLE_BRANCH));
  // Only `tags` (or `paths`) filters: tags-only does not run for a branch push; a paths filter still does.
  return asList(push.tags).length === 0;
}

/** The workflow files in a local checkout whose push trigger would run for a flagged candidate's branch. */
export function workflowsRunningOnFlaggedBranches(repoDir: string): string[] {
  const dir = join(repoDir, '.github', 'workflows');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /\.ya?ml$/i.test(f))
    .filter((f) => pushRunsOnFlaggedBranches(readFileSync(join(dir, f), 'utf8')))
    .sort();
}
