import { citableChecks, ReviewSchema, type EvidenceManifest, type Review } from '../verify/evidence.js';

export interface CheckedReview {
  valid: boolean;
  review: Review | null;
  problems: string[];
}

/**
 * A review counts only if it names the evidence it rests on, and that
 * evidence exists in the manifest as a check that ran and passed.
 */
export function checkReview(raw: unknown, evidence: EvidenceManifest): CheckedReview {
  const parsed = ReviewSchema.safeParse(raw);
  if (!parsed.success) {
    return { valid: false, review: null, problems: [`review does not match the schema: ${parsed.error.issues.map((i) => i.message).join('; ')}`] };
  }
  const review = parsed.data;
  const citable = citableChecks(evidence);
  const problems: string[] = [];
  if (review.verdict === 'approve' && review.reliedOn.length === 0) problems.push('an approval must cite at least one passing check');
  const unknown = review.reliedOn.filter((id) => !citable.has(id));
  if (unknown.length > 0) problems.push(`cites evidence that is missing or did not pass: ${unknown.join(', ')}`);
  return { valid: problems.length === 0, review, problems };
}
