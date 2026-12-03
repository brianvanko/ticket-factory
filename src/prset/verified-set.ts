/** What the plane verified for a ticket: the commits it ran together and what it decided. From the log's `verify` event. */
export interface VerifiedSet {
  round: number;
  gate: string;
  /** Head commit of every repo that was part of the verified combination. */
  heads: Record<string, string>;
}

/**
 * Problems with treating a set of open PRs as the combination the plane verified. The PRs must be exactly the verified
 * repos, the verification must not have failed, and (checked by each code host through `mergeable`'s `verifiedHead`)
 * every PR must still be at the commit that was verified. One member moving is enough to make the set untested.
 */
export function verifiedSetProblems(verified: VerifiedSet | undefined, prs: { repo: string }[]): string[] {
  if (!verified) return ['there is no verification record for this ticket, so no combination was tested'];
  const problems: string[] = [];
  if (verified.gate === 'fail') problems.push('the recorded verification failed');
  const inSet = new Set(Object.keys(verified.heads));
  const open = new Set(prs.map((p) => p.repo));
  const missing = [...inSet].filter((r) => !open.has(r));
  const extra = [...open].filter((r) => !inSet.has(r));
  if (missing.length) problems.push(`the verified set included ${missing.join(', ')}, which has no PR`);
  if (extra.length) problems.push(`${extra.join(', ')} has a PR that was not part of the verified set`);
  return problems;
}
