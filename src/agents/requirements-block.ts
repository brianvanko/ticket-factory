import type { Plan } from '../plan/schema.js';

/**
 * The plan's requirements as a block for a coder's or reviewer's input, with their ids. The coder maps each id to the proof it wrote;
 * the reviewer gives a verdict per id. Empty when the plan listed none.
 */
export function requirementsBlock(plan: Pick<Plan, 'requirements'>, role: 'coder' | 'reviewer'): string {
  const reqs = plan.requirements ?? [];
  if (reqs.length === 0) return '';
  const list = reqs.map((r) => `- ${r.id}: ${r.text}${r.source ? ` (ticket: "${r.source}")` : ''}`).join('\n');
  return role === 'coder'
    ? `## Requirements of the ticket\n\nThe plan lists these. In /workspace/out/evidence.json, \`proofs\` says for each id which test, journey, case or file shows it (see your brief). The plane checks every claim; one that points at a file you did not change counts for nothing.\n\n${list}`
    : `## Requirements of the ticket\n\nGive a verdict for each id in \`requirements\` of review.json (met, not_met or cannot_tell, and what you looked at). This is your opinion; the plane's own table decides what is shown.\n\n${list}`;
}
