import type { CheckedReview } from './reviewer.js';

/** At most this many requested fixes go back to the coder in one round. */
export const MAX_FIXES = 8;
const MAX_FIX_CHARS = 500;

/**
 * What the coder is told when the reviewer asked for changes that need no decision from a person. The reviewer's text is
 * model output, so it is trimmed and framed as a list of requests; the coder's own ground rules still apply, and the whole
 * round goes through the verification plane again before anyone sees it.
 */
export function reviewFeedback(fixes: string[]): string {
  const list = fixes.slice(0, MAX_FIXES).map((f) => `- ${f.replace(/\s+/g, ' ').trim().slice(0, MAX_FIX_CHARS)}`);
  return [
    'The previous attempt passed verification. An independent reviewer, who did not write it, asked for the changes below, none of which needs a decision from the owner.',
    'Make these changes and nothing else. Do not weaken, skip or delete any test to satisfy them. If one of them turns out to need a decision, leave it alone and say so in notProvenYet.',
    ...list,
  ].join('\n');
}

/** A candidate that got past the gate, with the review written about exactly that candidate. */
export interface Candidate<T> {
  round: number;
  gate: 'pass' | 'flagged';
  review: CheckedReview & { round: number };
  state: T;
}

const gateRank = (c: { gate: string }): number => (c.gate === 'pass' ? 1 : 0);
const reviewRank = (c: { review: CheckedReview }): number => (c.review.valid && c.review.review?.verdict === 'approve' ? 2 : c.review.valid ? 1 : 0);

/**
 * The candidate to open pull requests for. A passed gate beats a flagged one, then an approval beats a request for changes,
 * and a later round wins a tie because it has had the reviewer's fixes applied. So a fix round that fails the gate, or is
 * reviewed worse, is never chosen over what the owner would have got without it.
 */
export function pickCandidate<T>(candidates: Candidate<T>[]): Candidate<T> | undefined {
  let best: Candidate<T> | undefined;
  for (const c of candidates) {
    if (!best || gateRank(c) > gateRank(best) || (gateRank(c) === gateRank(best) && reviewRank(c) >= reviewRank(best))) best = c;
  }
  return best;
}

/** One sentence for the PR, under the review, saying whether a fix round happened and what it led to. Empty when none did. */
export function repairNote<T>(candidates: Candidate<T>[], chosen: Candidate<T>, roundsRun: number, stopped?: string): string | undefined {
  const first = candidates[0];
  // Only one round ran and none was stopped: no fix round was attempted, so there is nothing to explain.
  if (!first || (roundsRun < 2 && !stopped)) return undefined;
  const asked = first.review.review?.fixable.length ?? 0;
  if (asked === 0) return undefined;
  if (stopped && chosen.round === first.round) {
    return `The reviewer asked for ${asked} fix${asked === 1 ? '' : 'es'} that needed no decision from you, but the fix round could not finish (${stopped.replace(/\s+/g, ' ').slice(0, 200)}), so this is the first candidate, which passed verification. The requests are listed in the review below.`;
  }
  if (chosen.round !== first.round) {
    return `The reviewer asked for ${asked} fix${asked === 1 ? '' : 'es'} that needed no decision from you. They were applied in round ${chosen.round + 1}, which went through verification and review again. This is that candidate.`;
  }
  return `The reviewer asked for ${asked} fix${asked === 1 ? '' : 'es'} that needed no decision from you. A fix round was tried and did not improve on this candidate (it failed verification or was reviewed worse), so this is the first candidate and the requests are listed in the review below.`;
}
