import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyPatch, cloneAt, git } from '../util/git.js';
import { redactEmails } from '../util/pii.js';
import { FACTORY_BRANCH_PREFIX, type PushOptions } from './codehost.js';

const BOT = { name: 'factory-bot', email: 'factory-bot@example.invalid' };

/** The deterministic commit for a patch: fixed identity and date, so the same inputs always give the same SHA. */
async function buildCommit(source: string, opts: Pick<PushOptions, 'repo' | 'baseSha' | 'patch' | 'message' | 'date'>, work: string): Promise<string> {
  await cloneAt(source, opts.baseSha, work);
  const applied = await applyPatch(work, opts.patch);
  if (!applied.ok) throw new Error(`${opts.repo}: patch does not apply: ${applied.error}`);
  const env = {
    GIT_AUTHOR_NAME: BOT.name,
    GIT_AUTHOR_EMAIL: BOT.email,
    GIT_COMMITTER_NAME: BOT.name,
    GIT_COMMITTER_EMAIL: BOT.email,
    GIT_AUTHOR_DATE: opts.date,
    GIT_COMMITTER_DATE: opts.date,
  };
  // The message often carries a ticket title, which is outside text. Redacting here covers the code, the evidence and the prune commits.
  await git(work, ['commit', '-q', '--no-verify', '-m', redactEmails(opts.message)], env);
  return (await git(work, ['rev-parse', 'HEAD'])).trim();
}

/**
 * Builds the same commit `pushPatch` would push, but puts it in a local bare repo only (`refs/staging/<sha>`). Nothing
 * reaches the real code host. The verification plane clones this commit; only a candidate that passes the gate is pushed.
 */
export async function stagePatch(realSource: string, stagingDir: string, opts: Pick<PushOptions, 'repo' | 'baseSha' | 'patch' | 'message' | 'date'>): Promise<string> {
  const work = mkdtempSync(join(tmpdir(), 'factory-stage-'));
  try {
    const sha = await buildCommit(realSource, opts, work);
    await git(work, ['push', '-q', stagingDir, `HEAD:refs/staging/${sha}`]);
    return sha;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Commits a patch on top of its base commit and points the branch at it.
 * The commit is deterministic (fixed identity and date), so a retried push
 * produces the same SHA and finds the branch already in place.
 */
/** Fetches the staged commit into `work`, and returns its sha. The ref is named by the sha, so a ref that holds another object is refused. */
async function fetchStaged(staged: { source: string; sha: string }, realSource: string, work: string): Promise<string> {
  await git(work, ['init', '-q']);
  await git(work, ['remote', 'add', 'origin', realSource]);
  await git(work, ['fetch', '-q', '--no-tags', staged.source, `refs/staging/${staged.sha}`]);
  const got = (await git(work, ['rev-parse', 'FETCH_HEAD^{commit}'])).trim();
  if (got !== staged.sha) throw new Error(`the staged ref for ${staged.sha.slice(0, 12)} holds ${got.slice(0, 12)}; nothing was pushed`);
  return got;
}

export async function pushPatch(source: string, opts: PushOptions, findBranch: () => Promise<string | null>): Promise<string> {
  // The same rule a GitHub ruleset enforces on the factory's credential.
  if (!opts.branch.startsWith(FACTORY_BRANCH_PREFIX)) {
    throw new Error(`refusing to push ${opts.branch}: the factory may only push ${FACTORY_BRANCH_PREFIX}* branches`);
  }
  const work = mkdtempSync(join(tmpdir(), 'factory-push-'));
  try {
    // The verified object itself when it is in staging; otherwise the same deterministic commit, rebuilt.
    const sha = opts.staged ? await fetchStaged(opts.staged, source, work) : await buildCommit(source, opts, work);
    // Compared BEFORE any write to the host: the commit about to be published must be the one that was verified.
    if (opts.expectSha && sha !== opts.expectSha) {
      throw new Error(`${opts.repo}: the commit to be pushed (${sha.slice(0, 12)}) is not the one that was verified (${opts.expectSha.slice(0, 12)}); nothing was pushed`);
    }
    // Check before create: a retried step finds the branch already in place.
    const current = await findBranch();
    if (current !== sha) {
      if (opts.expectPrevious !== undefined && current !== opts.expectPrevious) {
        throw new Error(`${opts.repo}: ${opts.branch} is at ${current ? current.slice(0, 12) : '(missing)'} but the factory last pushed ${opts.expectPrevious ? opts.expectPrevious.slice(0, 12) : 'nothing'}; someone else changed it, so it was not overwritten`);
      }
      // A new branch needs no force. An existing factory branch is replaced only while it is still at the
      // commit just seen (a repair round replaces it), so a change someone else made in between is never
      // overwritten. This is the one force-push the factory makes, and only on its own factory/* branches.
      const lease = current ? [`--force-with-lease=refs/heads/${opts.branch}:${current}`] : [];
      await git(work, ['push', '-q', ...lease, 'origin', `${sha}:refs/heads/${opts.branch}`]);
    }
    return sha;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
