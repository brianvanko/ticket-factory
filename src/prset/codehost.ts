import type { EvidencePush } from './evidence-push.js';
import type { IntegrityVerdict } from './evidence-integrity.js';
import type { CiState, IntegrateOptions, IntegrateResult, RevertOptions } from './integrate.js';

export interface PullRequest {
  repo: string;
  number: number;
  branch: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
  headSha: string;
  /** Set once the PR was merged into the integration branch. */
  mergedSha?: string;
  /** Local host only: written before the branch moves, so a crash between the move and `mergedSha` is detected, not lost. */
  mergeIntent?: { mergedSha: string; before: string };
  /** Machine checks recorded against an exact commit. */
  checks: { name: string; sha: string; conclusion: 'pass' | 'flagged' | 'fail' }[];
  /** Human approvals recorded against an exact commit. */
  approvals: { reviewer: string; sha: string; at: string }[];
}

export interface PushOptions {
  repo: string;
  branch: string;
  baseSha: string;
  patch: string;
  message: string;
  /** Fixed commit date so a retried push produces the same SHA. */
  date: string;
  /**
   * What the branch must be at before this push replaces it: the commit the factory recorded for the previous round, or null
   * when this is the first push. If the branch is anywhere else (someone pushed to it, or it already existed), the push
   * is refused. Left out, only the narrow lease on the commit just read applies (older callers).
   */
  expectPrevious?: string | null;
  /**
   * The commit the verification plane checked. Compared with the commit about to be pushed BEFORE anything is written to the
   * host; a different commit is refused and nothing is pushed.
   */
  expectSha?: string;
  /**
   * The already-verified commit itself, in the factory's local staging repo (`refs/staging/<sha>`). When given it is pushed as
   * it is, not rebuilt from the patch, so what reaches the host is the very object that was verified.
   */
  staged?: { source: string; sha: string };
}

/**
 * What the host says about a PR's merge. `base` is the branch it was merged into, `headSha` the head it had, and `onBase` whether
 * the merge commit is really in that branch's history. Reconciliation adopts a merge only when all three match what the factory
 * recorded it intended.
 */
export interface MergeState {
  state: 'merged' | 'open' | 'closed';
  mergedSha?: string;
  base?: string;
  headSha?: string;
  onBase?: boolean;
}

/** What the factory wrote down BEFORE it asked the host to merge a PR. A merge that does not match it is not the factory's. */
export interface MergeIntent {
  repo: string;
  number: number;
  headSha: string;
  /** The branch it will be merged into. */
  base: string;
  /** The tip of that branch the change was verified on. */
  expectedBase: string;
  restoreTag: string;
}

/** What the owner said about a PR. Only people the host trusts (owner, member, collaborator) are included. */
export interface PrFeedback {
  state: 'open' | 'merged' | 'closed';
  items: { kind: 'review' | 'comment' | 'inline'; author: string; verdict?: string; path?: string; body: string }[];
}

/** What a host says about a PR now, for the running quality score. `headSha` is the branch head when it was merged. */
export interface PrOutcomeState {
  state: 'open' | 'merged' | 'closed';
  headSha?: string;
}

export interface CodeHost {
  /**
   * Adds the ticket's evidence folder to the PR branch as one commit on top of the verified commit (never by force) and returns
   * the new head. Absent on a host that cannot, and then no evidence is published.
   */
  publishEvidence?(o: Omit<EvidencePush, 'dir'>): Promise<string>;
  /**
   * Whether `head` is the verified commit or a descendant that differs only inside the evidence folder, read from git.
   * Anything else says no with the reasons, so evidence recorded for the verified commit never covers other code.
   */
  headIsVerified?(repo: string, verifiedSha: string, head: string): Promise<IntegrityVerdict>;
  /** A link to a file at a commit that keeps working after the branch is deleted (a blob link on GitHub, a relative path locally). */
  fileUrl?(repo: string, sha: string, path: string): string;
  /** The owner's reviews and comments on a PR, and whether it was merged. Absent on a host that cannot say (the local stand-in). */
  feedback?(repo: string, number: number): Promise<PrFeedback>;
  /** Where to clone the repo from. */
  source(repo: string): string;
  headSha(repo: string, ref: string): Promise<string>;
  findBranch(repo: string, branch: string): Promise<string | null>;
  /** Commits the patch on top of baseSha and points the branch at it. Returns the commit SHA. */
  pushBranch(opts: PushOptions): Promise<string>;
  findPr(repo: string, branch: string): Promise<PullRequest | null>;
  openPr(pr: Pick<PullRequest, 'repo' | 'branch' | 'base' | 'title' | 'body' | 'headSha'>): Promise<PullRequest>;
  updatePr(repo: string, number: number, patch: Partial<Pick<PullRequest, 'body' | 'headSha' | 'title'>>): Promise<PullRequest>;
  /** `note` is added to the status text only (a host shows it next to the check); it never changes the conclusion. */
  recordCheck(repo: string, sha: string, name: string, conclusion: 'pass' | 'flagged' | 'fail', note?: string): Promise<void>;
  approve(repo: string, number: number, sha: string, reviewer: string): Promise<void>;
  /**
   * Two keys: a passing check and a human approval, both for the PR's exact head SHA. With `verifiedHead`, the PR must also still
   * be at that commit: the one the plane verified together with the rest of its set.
   */
  mergeable(repo: string, number: number, verifiedHead?: string): Promise<{ ok: boolean; reasons: string[] }>;
  /**
   * Autonomous merge into the integration branch, only after verification passed for the exact head commit.
   * Tags the branch's previous commit as a restore point first. Safe to call again: a PR that is already merged
   * returns its merge commit. Never merges into a deploying branch.
   */
  integrate(repo: string, number: number, opts: IntegrateOptions): Promise<IntegrateResult>;
  /**
   * Whether a PR is merged, read from the host rather than the factory's log. Used after a crash to find out what the host
   * really holds. `mergedSha` is set when merged.
   */
  mergeState(repo: string, number: number): Promise<MergeState>;
  /** Read-only: whether a PR is open, merged or closed without merging, and the head it had when merged. */
  prState(repo: string, number: number): Promise<PrOutcomeState>;
  /** State of the repo's own CI on a commit (not the factory's verification status). */
  ciState(repo: string, sha: string): Promise<CiState>;
  /** Opens a PR that reverts a merge on the integration branch. A person merges it. */
  openRevert(opts: RevertOptions): Promise<PullRequest>;
}

export const FACTORY_BRANCH_PREFIX = 'factory/';
export const VERIFICATION_CHECK = 'factory/verification';
/**
 * How the description of a flagged status starts. The state of a flagged status is a setting (yellow by default); this text is what
 * `mergeable` and `integrate` read, so that a flagged commit never counts as passed even when the setting makes the state green.
 */
export const NEEDS_LOOK = 'Needs a human look';
