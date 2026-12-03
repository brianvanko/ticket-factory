import { mkdirSync, rmSync } from 'node:fs';
import { must, run } from './exec.js';

let auth: NodeJS.ProcessEnv = {};

/**
 * Sends a credential with every git request to URLs under `urlPrefix`. It is
 * passed to git through the environment, so it is never written to a
 * checkout's config, a remote URL or a command line.
 */
export function setGitAuth(urlPrefix: string, username: string, token: string): void {
  auth = {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${urlPrefix}.extraheader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`${username}:${token}`).toString('base64')}`,
  };
}

/** Git environment that ignores the operator's config and never prompts. */
export function gitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...auth,
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    ...extra,
  };
}

/** A git call that has not finished in this long is stopped. Long enough for a large clone or push, short enough that a hung remote or a stuck prompt cannot hold a ticket forever. */
export const GIT_TIMEOUT_MS = 300_000;

export async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}, input?: string, opts: { timeoutMs?: number; allowTruncated?: boolean } = {}): Promise<string> {
  return must('git', args, { cwd, env: gitEnv(env), input, timeoutMs: opts.timeoutMs ?? GIT_TIMEOUT_MS, ...(opts.allowTruncated ? { allowTruncated: true } : {}) });
}

/**
 * Fresh checkout of `source` at exactly `sha`, holding that commit and its
 * ancestors only. Other branches are not fetched, so a workspace handed to an
 * agent cannot contain a later fix that happens to live in the same repo.
 */
export async function cloneAt(source: string, sha: string, dest: string): Promise<void> {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  await git(dest, ['init', '-q']);
  await git(dest, ['remote', 'add', 'origin', source]);
  // Lets the local transport serve a commit that is not a branch tip.
  await git(dest, ['-c', 'uploadpack.allowAnySHA1InWant=true', 'fetch', '-q', '--no-tags', 'origin', sha], {}, undefined, { timeoutMs: 900_000 });
  await git(dest, ['checkout', '-q', '--detach', 'FETCH_HEAD']);
}

export async function revParse(repo: string, ref: string): Promise<string | null> {
  const r = await run('git', ['rev-parse', '--verify', '-q', `${ref}^{commit}`], { cwd: repo, env: gitEnv() });
  return r.code === 0 ? r.stdout.trim() : null;
}

/**
 * Brings a local clone's branch up to date with its `origin`, fast-forward only, so a read of "the default branch" is what the code
 * host has now and not what the clone had when someone last fetched. Does nothing when the repo has no origin, the branch is the
 * one checked out, the remote is unreachable, or the update would not be a fast-forward. Returns whether the branch moved.
 */
export async function syncBranchFromOrigin(repo: string, branch: string): Promise<boolean> {
  const before = await revParse(repo, `refs/heads/${branch}`);
  const r = await run('git', ['fetch', '--quiet', 'origin', `refs/heads/${branch}:refs/heads/${branch}`], { cwd: repo, env: gitEnv(), timeoutMs: 60_000 });
  if (r.code !== 0) return false;
  return (await revParse(repo, `refs/heads/${branch}`)) !== before;
}

export async function applyPatch(repo: string, patch: string, checkOnly = false): Promise<{ ok: boolean; error: string }> {
  const args = ['apply', '--index', '--whitespace=nowarn'];
  if (checkOnly) args.push('--check');
  const r = await run('git', args, { cwd: repo, env: gitEnv(), input: patch });
  return { ok: r.code === 0, error: r.stderr.trim() };
}

export async function diff(repo: string, base: string, head: string): Promise<string> {
  return git(repo, ['diff', '--binary', '--no-color', base, head]);
}

export interface ChangedFile {
  status: string;
  path: string;
}

/**
 * Paths whose added lines contain an email address, between two commits. Only paths come back, never the address itself, so the
 * answer can go into a report. Binary files have no added lines here and cannot match.
 */
export async function pathsWithAddedEmail(repo: string, base: string, head: string, hasEmail: (line: string) => boolean): Promise<string[]> {
  const out = await git(repo, ['diff', '-U0', '--no-color', '--no-renames', '--no-ext-diff', base, head]);
  const hits = new Set<string>();
  let file = '';
  for (const line of out.split('\n')) {
    if (line.startsWith('+++ ')) file = line.startsWith('+++ b/') ? line.slice(6) : '';
    else if (line.startsWith('+') && file && hasEmail(line.slice(1))) hits.add(file);
  }
  return [...hits];
}

export async function changedFiles(repo: string, base: string, head: string): Promise<ChangedFile[]> {
  const out = await git(repo, ['diff', '--name-status', '--no-renames', base, head]);
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [status = '', path = ''] = line.split('\t');
      return { status, path };
    });
}
