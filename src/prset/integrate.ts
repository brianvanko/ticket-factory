import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cloneAt, git } from '../util/git.js';
import { FACTORY_BRANCH_PREFIX } from './codehost.js';

export interface IntegrateOptions {
  /** The non-deploying branch autonomous merges may go to. Never a deploying branch. */
  integrationBranch: string;
  ticket: string;
  /** Fixed once per ticket so a retry finds the same restore tag. */
  at: string;
  /** The head commit this PR had when it was verified and reviewed. A different head is never merged. */
  expectedHead: string;
  /** The integration branch tip the change was built and verified on. If the branch moved, it must be verified again. */
  expectedBase: string;
}

export interface IntegrateResult {
  merged: boolean;
  mergedSha?: string;
  /** Tag on the integration branch's commit from before the merge. */
  restoreTag?: string;
  reasons: string[];
}

export interface RevertOptions {
  repo: string;
  mergedSha: string;
  ticket: string;
  integrationBranch: string;
  at: string;
}

export type CiState = 'success' | 'failure' | 'pending' | 'none';

/** Branch names that deploy or look like they do. A merge there is always a person's. */
const DEPLOYING = /^(main|master|trunk|release|releases|prod|production|deploy|live|stable)([/._-].*)?$/i;

/** `restore/BUG-1-20261123T010203Z`: a valid ref name for any ticket id. */
export function restoreTagName(ticket: string, at: string): string {
  const stamp = new Date(at).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const safe = ticket.replace(/[^A-Za-z0-9._-]/g, '-');
  return `restore/${safe}-${stamp}`;
}

/**
 * What stops an autonomous merge. The only key is the machine one (verification passed for the exact head commit);
 * the human key is not asked for here, which is why the target must be the non-deploying integration branch.
 */
export function integrationBlockers(i: {
  base: string;
  integrationBranch: string;
  /** Branches that deploy. A merge there is always a human step. */
  neverAuto: string[];
  verification: string | undefined;
  changesRequested: boolean;
  headSha?: string;
  expectedHead?: string;
  /** The head differs from `expectedHead` only by evidence the factory added (checked by the host from git); it counts as the verified head. */
  headVerified?: boolean;
}): string[] {
  const reasons: string[] = [];
  if (!i.integrationBranch) reasons.push('no integration branch is configured');
  if (i.neverAuto.includes(i.base) || DEPLOYING.test(i.base)) reasons.push(`${i.base} is a deploying branch; only a person merges there`);
  if (i.base !== i.integrationBranch) reasons.push(`the pull request targets ${i.base}, not the integration branch ${i.integrationBranch}`);
  if (!i.verification) reasons.push('no verification evidence for the head commit');
  else if (i.verification !== 'pass') reasons.push(`verification is "${i.verification}" for the head commit`);
  if (i.changesRequested) reasons.push('a reviewer has requested changes');
  if (i.expectedHead && i.headSha && i.headSha !== i.expectedHead && !i.headVerified) reasons.push(`the pull request head is ${i.headSha.slice(0, 8)}, not the ${i.expectedHead.slice(0, 8)} that was verified and reviewed`);
  return reasons;
}

/**
 * Reverts a merge on the integration branch as a new commit on a new factory branch, for a person to merge.
 * Plain push to a new branch: nothing is rewritten and nothing is deleted.
 */
export async function pushRevert(source: string, o: RevertOptions): Promise<{ branch: string; headSha: string }> {
  const branch = `${FACTORY_BRANCH_PREFIX}revert-${o.ticket}-${o.repo}`;
  const work = mkdtempSync(join(tmpdir(), 'factory-revert-'));
  try {
    await cloneAt(source, o.mergedSha, work);
    const parents = (await git(work, ['rev-list', '--parents', '-n', '1', 'HEAD'])).trim().split(' ').length - 1;
    const env = { GIT_AUTHOR_NAME: 'factory-bot', GIT_AUTHOR_EMAIL: 'factory-bot@example.invalid', GIT_COMMITTER_NAME: 'factory-bot', GIT_COMMITTER_EMAIL: 'factory-bot@example.invalid', GIT_AUTHOR_DATE: o.at, GIT_COMMITTER_DATE: o.at };
    await git(work, ['revert', '--no-edit', ...(parents > 1 ? ['-m', '1'] : []), 'HEAD'], env);
    const headSha = (await git(work, ['rev-parse', 'HEAD'])).trim();
    await git(work, ['push', '-q', 'origin', `HEAD:refs/heads/${branch}`]);
    return { branch, headSha };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** The restore point is the integration branch tip as it was before the merge. A tag that points elsewhere is not one. */
export function checkBase(before: string | null, o: IntegrateOptions): string[] {
  if (!before) return [`the integration branch ${o.integrationBranch} does not exist`];
  if (before !== o.expectedBase) {
    return [`the integration branch moved to ${before.slice(0, 8)} since this change was verified on ${o.expectedBase.slice(0, 8)}; it must be verified again`];
  }
  return [];
}
