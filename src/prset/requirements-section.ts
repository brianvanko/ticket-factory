import type { CheckedReview } from '../review/reviewer.js';
import type { EvidenceManifest } from '../verify/evidence.js';
import { summarise, type RequirementRow } from '../verify/requirements.js';
import { safeInline } from '../util/markdown.js';
import { redactEmails } from '../util/pii.js';
import { capAtWord } from './text.js';

/** What a person reads in the status column. The plane's word first; a model's opinion is always labelled as one. */
const WORDS: Record<RequirementRow['status'], string> = {
  shown: '**shown** by the plane',
  'proven-by-plane': '**proven from the patch** by the plane',
  'change-made': 'a change was made (not proved)',
  'claimed-only': '**claimed only**',
  'not-shown': '**not shown**',
  violated: '**violated**',
};

type ReviewerSays = 'met' | 'not_met' | 'cannot_tell';

/** The reviewer's verdict per requirement id, only when the review is valid (backed by passing evidence). */
function reviewerVerdicts(review: CheckedReview): Map<string, ReviewerSays> {
  const out = new Map<string, ReviewerSays>();
  if (!review.valid || !review.review?.requirements) return out;
  for (const r of review.review.requirements) out.set(r.id, r.verdict);
  return out;
}

/**
 * One table cell: ticket text made safe (mentions and links neutralised, no email address), on one line, cut at a word with an
 * ellipsis (never mid-word). A backslash is escaped before a pipe, so `a\|b` cannot turn the pipe into a live column break.
 */
const cell = (text: string, max = 200): string => capAtWord(redactEmails(safeInline(text)), max).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');

/** The status as shown: the plane's, with the reviewer's opinion added and labelled. */
function statusText(row: RequirementRow, says: ReviewerSays | undefined): string {
  const open = row.status === 'claimed-only' || row.status === 'not-shown' || row.status === 'violated';
  if (says === 'not_met') return `${WORDS[row.status]}; the reviewer says it is **NOT met**`;
  if (says === 'met' && open) return `${WORDS[row.status]}; the reviewer says it is met (a model's opinion, not proof)`;
  if (says === 'cannot_tell' && open) return `${WORDS[row.status]}; the reviewer could not tell`;
  return WORDS[row.status];
}

/** The requirements the reviewer says are not met, whatever the plane showed. */
export function reviewerNotMet(review: CheckedReview): string[] {
  return [...reviewerVerdicts(review)].filter(([, v]) => v === 'not_met').map(([id]) => id);
}

/** " Requirements shown: 3 of 4." for the headline, or '' for a manifest from before requirements existed. */
export function requirementsHeadline(evidence: EvidenceManifest): string {
  const r = evidence.requirements;
  if (!r) return '';
  if (!r.listed) return ' The plan listed no requirements.';
  const s = summarise(r);
  return ` Requirements shown: ${s.shown} of ${s.total}.`;
}

/** Lines for "What to look at": each requirement the plane could not show, and each the reviewer says is not met. */
export function requirementsToLookAt(evidence: EvidenceManifest, review: CheckedReview): string[] {
  const r = evidence.requirements;
  if (!r) return [];
  if (!r.listed) return ["The plan listed no requirements, so the ticket's asks are not mapped to any proof: check by hand that it does what the ticket says."];
  const says = reviewerVerdicts(review);
  return r.rows
    .filter((row) => row.status === 'claimed-only' || row.status === 'not-shown' || row.status === 'violated' || says.get(row.id) === 'not_met')
    .map((row) => `${row.id} ("${cell(row.text, 120)}") is ${row.status === 'claimed-only' ? 'claimed only' : row.status === 'not-shown' ? 'not shown' : row.status === 'violated' ? 'violated' : 'shown'}${row.reason ? ` (${cell(row.reason, 160)})` : ''}${says.get(row.id) === 'not_met' ? '; the reviewer says it is not met' : ''}`);
}

/**
 * The requirements lines for the page's "Needs your eye": a claimed-only or violated requirement stays on its own line (it is
 * something to check), and every requirement the plane simply could not show is ONE line, so the page stays readable. Requirements
 * the reviewer says are not met are named once in their own line (see `attention`), not repeated here.
 */
export function requirementsToLookAtGrouped(evidence: EvidenceManifest, review: CheckedReview): string[] {
  const r = evidence.requirements;
  if (!r) return [];
  if (!r.listed) return ["The plan listed no requirements, so the ticket's asks are not mapped to any proof: check by hand that it does what the ticket says."];
  const says = reviewerVerdicts(review);
  const out = r.rows
    .filter((row) => row.status === 'claimed-only' || row.status === 'violated')
    .map((row) => `${row.id} ("${cell(row.text, 120)}") is ${row.status === 'claimed-only' ? 'claimed only' : 'violated'}${row.reason ? ` (${cell(row.reason, 160)})` : ''}${says.get(row.id) === 'not_met' ? '; the reviewer says it is not met' : ''}`);
  const unshown = r.rows.filter((row) => row.status === 'not-shown' && says.get(row.id) !== 'not_met');
  if (unshown.length > 0) {
    const met = unshown.filter((row) => says.get(row.id) === 'met').length;
    const judged = says.size > 0 ? `; the reviewer judged ${met} of them met` : '';
    out.push(`${unshown.length} of ${r.rows.length} requirement${r.rows.length === 1 ? '' : 's'} ${unshown.length === 1 ? 'is' : 'are'} not proven by a test the plane ran${judged} (listed in the table below).`);
  }
  return out;
}

/** The line under the headline when the reviewer says a requirement is not met. Empty otherwise. */
export function requirementBanner(review: CheckedReview): string[] {
  const ids = reviewerNotMet(review);
  return ids.length === 0 ? [] : [`> ⚠ The reviewer says ${ids.length === 1 ? 'this requirement of the ticket is' : 'these requirements of the ticket are'} **not met**: ${ids.join(', ')}. See the table below.`];
}

/** The table that answers "how do I know the ticket is done". Empty for a manifest from before requirements existed. */
export function requirementsSection(evidence: EvidenceManifest, review: CheckedReview): string[] {
  const r = evidence.requirements;
  if (!r) return [];
  const lines = ['### What the ticket asked for, and what shows it is done', ''];
  if (!r.listed) {
    lines.push("The plan listed no requirements, so the ticket's asks are not mapped to any proof. Read the ticket and the change side by side.");
    return lines;
  }
  const says = reviewerVerdicts(review);
  lines.push('| | What was asked | Status | What shows it |', '| --- | --- | --- | --- |');
  for (const row of r.rows) {
    const asked = row.source && row.source !== row.text ? `${cell(row.text, 160)} (ticket: "${cell(row.source, 120)}")` : cell(row.text, 200);
    const proof = row.proof ? cell(row.proof, 240) : '';
    lines.push(`| ${row.id} | ${asked} | ${statusText(row, says.get(row.id))} | ${proof}${row.reason ? `${proof ? ' — ' : ''}${cell(row.reason, 200)}` : ''} |`);
  }
  const s = summarise(r);
  const parts = [`Shown by the plane: ${s.shown} of ${s.total}.`];
  if (s.changeMade > 0) parts.push(`A change was made but not proved: ${s.changeMade}.`);
  if (s.open.length > 0) parts.push(`Not shown: ${s.open.join(', ')}.`);
  lines.push('', parts.join(' '), '', '_"Shown" means a test or journey the plane ran itself, on the exact commits: a test added by this change that fails on the base and passes here, or cases you wrote that passed. A test is judged by its whole file, not each test in it. "Proven from the patch" means a rule about the patch itself (files left alone, no dependency change, no email added) that the plane checked in git. What the coder or the reviewer says is listed but is never counted as shown._');
  return lines;
}
