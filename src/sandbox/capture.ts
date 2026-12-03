import { matchesAny } from '../util/glob.js';

/**
 * How an agent's work becomes a patch: everything under the repo that git would track, against the base commit. `git add -A`
 * leaves out a file that .gitignore matches, so a new file in an ignored folder vanished and a documentation ticket in a repo that
 * ignores `docs/` produced an empty patch after the agent had done all its work.
 *
 * Adding every ignored file is not the answer: ignored means caches, virtual environments, `.env` files. So ignored files are
 * added only when they are under paths the workspace explicitly allows (`patch.includeIgnored`, documentation by default), and
 * the rest are reported so an empty or short patch can say why.
 */

export const MAX_FORCED_FILES = 200;

export interface IgnoredSplit {
  /** Ignored files under an allowed path, to be added with `git add -f`. */
  add: string[];
  /** Ignored files that stay out. */
  skipped: string[];
}

const hasControlChar = (p: string): boolean => [...p].some((c) => c.charCodeAt(0) < 32);
const safe = (p: string): boolean => p.length > 0 && p.length < 400 && !p.startsWith('/') && !p.startsWith('-') && !p.split('/').includes('..') && !hasControlChar(p);

/** Splits the output of `git ls-files --others --ignored --exclude-standard` (one path per line). */
export function splitIgnored(listing: string, includeGlobs: string[]): IgnoredSplit {
  const add: string[] = [];
  const skipped: string[] = [];
  for (const line of listing.split('\n')) {
    const p = line.trim();
    if (!p) continue;
    if (safe(p) && matchesAny(p, includeGlobs) && add.length < MAX_FORCED_FILES) add.push(p);
    else skipped.push(p);
  }
  return { add, skipped };
}

/** What to tell a person when an agent's files were left out, or '' when none were. */
export function skippedNote(skipped: string[], includeGlobs: string[]): string {
  if (skipped.length === 0) return '';
  const first = skipped.slice(0, 5).join(', ');
  return `${skipped.length} file(s) the agent created are ignored by the repo's .gitignore and were not included (${first}${skipped.length > 5 ? ', …' : ''}). If they belong in the change, add their folder to patch.includeIgnored (now: ${includeGlobs.join(', ') || 'nothing'}).`;
}

const shq = (v: string): string => `'${v.replace(/'/g, `'\\''`)}'`;
const GITC = '-c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.quotepath=off';

/**
 * Settings in a repo's own `.git/config` that make git run a program during `add` or `diff`: a clean, smudge or process filter, a
 * diff driver or textconv, an external diff, a file system monitor, a pager, or an include that could bring such a setting in.
 * An agent can write that file in its workspace. Where git runs on the host (the handoff runner), a repo that carries one is not
 * read at all. Where git runs in the sandbox image the same setting runs inside the container, which is why that path is safe.
 * Takes the output of `git config --local --list`; returns the offending keys (names only, never values).
 */
const UNSAFE_CONFIG_KEY = /^(filter\..*\.(clean|smudge|process)|diff\..*\.(command|textconv)|diff\.external|core\.(fsmonitor|pager|sshcommand|askpass|editor)|include\.|includeif\.)/i;
export function unsafeRepoConfig(configList: string): string[] {
  const keys: string[] = [];
  for (const line of configList.split('\n')) {
    const key = line.split('=')[0]!.trim();
    if (key && UNSAFE_CONFIG_KEY.test(key)) keys.push(key);
  }
  return keys;
}

/**
 * The two shell commands that turn an agent's workspace into a patch, run in the sandbox image.
 *
 * Each runs in its own container with its own empty /tmp, so the second cannot rely on the temporary index the first built:
 * it rebuilds it. (Relying on it read as "every file deleted", an 8 MB patch.) The first lists the ignored new files; the
 * second, given the ones that may be added, makes the patch.
 */
export function captureCommands(repoDir: string, baseSha: string): { list: string; patch: (add: string[]) => string } {
  const setup = `cd ${repoDir} && export GIT_INDEX_FILE=/tmp/factory-index && git read-tree ${baseSha} && git ${GITC} add -A`;
  return {
    list: `${setup} && git ${GITC} ls-files --others --ignored --exclude-standard`,
    patch: (add) => `${setup} && ${add.length ? `git ${GITC} add -f -- ${add.map(shq).join(' ')} && ` : ''}git -c core.fsmonitor=false diff --cached --no-ext-diff --no-textconv --binary --no-color ${baseSha}`,
  };
}
