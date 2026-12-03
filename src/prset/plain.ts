import type { Ticket } from '../intake/tracker.js';
import type { Plan } from '../plan/schema.js';
import type { CheckedReview } from '../review/reviewer.js';
import { redactEmails } from '../util/pii.js';
import type { Check, EvidenceManifest, Flag } from '../verify/evidence.js';
import { summarise } from '../verify/requirements.js';
import { requirementsToLookAt, requirementsToLookAtGrouped, reviewerNotMet } from './requirements-section.js';
import { capAtWord } from './text.js';

export { capAtWord };

/**
 * The words a reviewer reads at the top of a pull request. Everything here turns what the plane recorded into plain sentences;
 * the raw form (check ids, flag kinds, levels) stays in the folded "Technical details". Nothing is dropped, only moved.
 */

const LEVEL_WORDS: Record<string, string> = {
  L0: 'build and static checks',
  L1: 'unit tests',
  L2: 'contract checks',
  L3: 'partial integration',
  L4: 'full stack',
};

const CHECK_WORDS: Record<string, string> = {
  unit: 'unit tests',
  static: 'static checks',
  install: 'install',
  boot: 'stack start-up',
  journeys: 'browser journeys',
  postgres: 'real-Postgres tests',
  mutation: 'mutation check',
  unused: 'unused-code check',
};

export const oneLine = (text: string, max: number): string => capAtWord(text, max);

/** The first sentence, or the first `max` characters when there is no early full stop. */
export const firstSentence = (text: string, max = 240): string => {
  const t = text.replace(/\s+/g, ' ').trim();
  const m = /^(.{20,}?[.!?])(\s|$)/.exec(t);
  return oneLine(m ? m[1]! : t, max);
};

/** A check id such as `L4:stack:journeys` in words. An id this does not know is returned unchanged. */
export function plainCheckId(id: string): string {
  const parts = id.split(':');
  const last = parts[parts.length - 1] ?? '';
  const head = parts[0] ?? '';
  if (/^[LPMU]\d?$/.test(head) && CHECK_WORDS[last]) return CHECK_WORDS[last]!;
  return id;
}

/** Plain words for the machine's phrases: levels, reproduction grades and check ids. Emails are removed. */
export function plainText(text: string): string {
  return redactEmails(text)
    .replace(/\s*\(R[012]\)/g, '')
    .replace(/\b[LPMU]\d?:[A-Za-z0-9_.-]+(?::[A-Za-z0-9_.-]+)*/g, (id) => plainCheckId(id))
    .replace(/\bevidence reached (L[0-4]|none); the plan's target is (L[0-4])/i, (_m, a: string, b: string) => `the checks only got as far as ${LEVEL_WORDS[a] ?? 'the start'}; the plan aimed for ${LEVEL_WORDS[b] ?? b}`)
    .replace(/\bL([0-4])\b/g, (_m, d: string) => LEVEL_WORDS[`L${d}`] ?? `L${d}`)
    .replace(/\bR0\b/g, 'not reproduced')
    .replace(/\bsealed cases\b/gi, (m) => (m[0] === 'S' ? 'Hidden cases' : 'hidden cases'));
}

/** The tag at the front of the title: what kind of change this is. */
export function kindTag(ticket: Ticket, plan: Plan): string {
  const labels = ticket.labels ?? [];
  if (labels.includes('security-bump')) return 'Security fix';
  if (labels.some((l) => l === 'playbook:security-fix' || l === 'playbook:security-audit')) return 'Security';
  if (labels.some((l) => l === 'playbook:primitive-map' || l === 'playbook:teach')) return 'Documentation';
  if (labels.includes('playbook:migration')) return 'Migration';
  if (labels.includes('playbook:component')) return 'New component';
  if (labels.includes('playbook:perf-issue')) return 'Performance';
  return plan.kind === 'bug' ? 'Bug fix' : plan.kind === 'feature' ? 'Feature' : 'Change';
}

/** How the reviewer's verdict reads in one phrase, or null when there was no usable review. */
export function reviewerPhrase(review: CheckedReview): string | null {
  if (!review.review) return null;
  if (!review.valid) return 'verdict not backed by passing evidence';
  if (review.review.verdict === 'approve') return 'approved';
  const n = (review.review.fixable ?? []).length;
  return n > 0 ? `asked for changes (${n} fix${n === 1 ? '' : 'es'} not applied)` : 'asked for changes that need your decision';
}

const targetedAdvisories = (ticket: Ticket): string[] => (ticket.labels ?? []).filter((l) => l.startsWith('advisory:')).map((l) => l.slice('advisory:'.length));

function scanLine(evidence: EvidenceManifest, ticket: Ticket): string[] {
  const out: string[] = [];
  const targeted = targetedAdvisories(ticket);
  for (const r of evidence.security?.repos ?? []) {
    if (r.unsupported || !r.diff) {
      out.push(`Vulnerability scan of ${r.repo}: not available.`);
      continue;
    }
    const critical = r.diff.fixed.filter((a) => a.severity.toLowerCase() === 'critical').length;
    const fixed = r.diff.fixed.length;
    const parts = [`Fixes ${fixed} known vulnerabilit${fixed === 1 ? 'y' : 'ies'}${critical > 0 ? ` (${critical} critical)` : ''}, adds ${r.diff.introduced.length} new.`];
    if (r.diff.remaining.length > 0) {
      const fixedIds = new Set(r.diff.fixed.map((a) => a.id));
      const gotAll = targeted.filter((id) => fixedIds.has(id)).length;
      parts.push(targeted.length > 0 ? `${r.diff.remaining.length} remain elsewhere; this ticket targeted ${targeted.length} and fixed ${gotAll}.` : `${r.diff.remaining.length} remain.`);
    }
    if (r.notScanned && r.notScanned.length > 0) parts.push(`${r.notScanned.length} part${r.notScanned.length === 1 ? '' : 's'} of the repo could not be scanned.`);
    out.push(parts.join(' '));
  }
  return out;
}

/** Only what is not simply green: the table shows the rest. Empty when every applicable level passed. */
function levelsExceptions(evidence: EvidenceManifest): string {
  const names = (status: string): string[] => evidence.levels.filter((l) => l.status === status).map((l) => LEVEL_WORDS[l.level] ?? l.level);
  const failed = names('failed');
  const notRun = names('not_run');
  const bits: string[] = [];
  if (failed.length > 0) bits.push(`FAILED: ${failed.join(', ')}`);
  if (notRun.length > 0) bits.push(`not run: ${notRun.join(', ')}`);
  return bits.length > 0 ? `Checks ${bits.join('; ')}.` : '';
}

function reproPhrase(evidence: EvidenceManifest, plan: Plan): string | null {
  const g = evidence.repro.grade;
  if (g === 'R2') return 'Reproduced on the running app before the fix; gone after it.';
  if (g === 'R1') return 'Reproduced by a failing test before the fix; it passes after.';
  return plan.kind === 'bug' ? 'The bug was not reproduced automatically.' : null;
}

/** The RESULT block: at most five lines, the answer and the headline numbers. */
export function resultLines(evidence: EvidenceManifest, review: CheckedReview, plan: Plan, ticket: Ticket): string[] {
  const lines: string[] = [];
  const attentionCount = attention(evidence, review).length;
  lines.push(
    evidence.gate === 'pass'
      ? 'All checks passed.'
      : evidence.gate === 'fail'
      ? 'A check failed, so this is not ready.'
      : `Nothing failed, but the proof is incomplete: ${attentionCount > 0 ? `${attentionCount} thing${attentionCount === 1 ? '' : 's'} need${attentionCount === 1 ? 's' : ''} a human look` : 'a human should look'}.`,
  );
  // Said first and plainly: a Docker problem is not a verdict on the change.
  if (evidence.flags.some((f) => f.kind === 'infrastructure-fault')) lines.push('Some checks could not run because of a Docker problem, not because of the change.');
  const repro = reproPhrase(evidence, plan);
  const exceptions = levelsExceptions(evidence);
  if (repro || exceptions) lines.push([repro, exceptions].filter(Boolean).join(' '));

  const s = evidence.sealed;
  const hidden = s.notApplicable ? null : s.status === 'did_not_run' ? 'Hidden cases did not run.' : s.failedCases.length > 0 ? `Hidden cases: ${s.passed} of ${s.total} passed.` : `${s.passed} of ${s.total} hidden cases passed.`;
  const a = evidence.acceptance;
  const accept = a && a.total > 0 ? (a.status === 'did_not_run' ? 'Your acceptance cases did not run.' : `${a.passed} of ${a.total} of your acceptance cases passed.`) : null;
  const both = [hidden, accept].filter(Boolean).join(' ');
  if (both) lines.push(both);

  lines.push(...scanLine(evidence, ticket));
  const r = evidence.requirements;
  if (r) lines.push(r.listed ? `Requirements shown by the plane: ${summarise(r).shown} of ${summarise(r).total}.` : 'The plan listed no requirements, so the ticket\'s asks are not mapped to proof.');
  const rp = reviewerPhrase(review);
  lines.push(`Reviewer: ${rp ?? 'no usable review'}.`);
  // Five lines at most: join the tail rather than drop a fact.
  if (lines.length > 5) return [...lines.slice(0, 4), lines.slice(4).join(' ')];
  return lines;
}

const humanKind = (kind: string): string => {
  const t = kind.replace(/-/g, ' ');
  return t.charAt(0).toUpperCase() + t.slice(1);
};

/** One flag as a sentence a reviewer can act on. */
export function plainFlag(f: Flag): string {
  // Every branch goes through plainText, which also removes email addresses: this text reaches the PR body and the commit status.
  if (f.kind === 'infrastructure-fault') return `Part of this change ${plainText(oneLine(f.detail, 400))}.`;
  if (f.kind === 'design-reference-unreadable') return plainText(oneLine(f.detail, 400));
  if (f.kind === 'test-not-collected') return plainText(oneLine(f.detail, 400));
  if (f.kind === 'browser-errors-seen') {
    const m = /saw in the browser: (.*?)(?: \(not compared with the base[^)]*\))?$/.exec(f.detail);
    const seen = m?.[1] ? plainText(oneLine(m[1].split(' | ').slice(0, 2).join(' | '), 150)) : '';
    const notCompared = /not compared with the base/.test(f.detail);
    return `Passing journeys saw browser errors${seen ? ` (${seen})` : ''}. ${notCompared ? 'These were not compared with the base commits, so it is not known whether they are new.' : 'Check they are not new.'}`;
  }
  return `${humanKind(f.kind)}${f.file ? ` in ${f.file}` : ''}: ${firstSentence(plainText(f.detail), 200)}`;
}

/** The text of a flag as decideGate writes it into the reasons, so the same fact is not listed twice. */
const reasonOfFlag = (f: Flag): string => `${f.kind}${f.file ? ` in ${f.repo}/${f.file}` : ''}: ${f.detail}`;

/**
 * What a human must decide or check, in plain words, for the page's "Needs your eye". Order: a failed infrastructure check, a
 * requirement the reviewer says is not met, the reviewer asking for changes, what the plane flagged, then the requirements the plane
 * could not show, grouped into ONE line so that thirty "not shown" rows cannot bury the things that matter. `attentionFull` has every row.
 */
export function attention(evidence: EvidenceManifest, review: CheckedReview): string[] {
  return attentionWith(evidence, review, requirementsToLookAtGrouped(evidence, review));
}

/** The same items with one line per requirement, for the folded "Everything that needs a look". */
export function attentionFull(evidence: EvidenceManifest, review: CheckedReview): string[] {
  return attentionWith(evidence, review, requirementsToLookAt(evidence, review));
}

function attentionWith(evidence: EvidenceManifest, review: CheckedReview, requirementLines: string[]): string[] {
  const out: string[] = [];
  // First: nothing else on the page can be trusted as complete until the checks that could not run have run.
  for (const f of evidence.flags) if (f.kind === 'infrastructure-fault') out.push(plainFlag(f));
  const notMet = reviewerNotMet(review);
  if (notMet.length > 0) out.push(`The reviewer says ${notMet.length === 1 ? 'a requirement is' : 'requirements are'} not met: ${notMet.join(', ')} (see the table below).`);
  if (review.valid && review.review?.verdict === 'request_changes') out.push('The reviewer asked for changes: read "Reviewer\'s notes" below.');
  else if (!review.valid && review.review) out.push(`The reviewer's verdict is not backed by passing evidence: ${oneLine(plainText(review.problems.join('; ')), 160)}`);
  const flagReasons = new Set(evidence.flags.map(reasonOfFlag));
  for (const x of evidence.reasons) if (!flagReasons.has(x)) out.push(oneLine(plainText(x), 220).replace(/^./, (c) => c.toUpperCase()));
  for (const f of evidence.flags) out.push(plainFlag(f));
  for (const x of requirementLines) out.push(oneLine(plainText(x), 220));
  return [...new Set(out)];
}

/** The commit status text for a flagged gate: how many things need a look, and the first one. 140 characters at most. */
export function flaggedStatusText(evidence: EvidenceManifest, review: CheckedReview): string {
  const items = attention(evidence, review);
  const head = 'Needs a human look';
  return (items.length === 0 ? `${head}; see the PR body` : `${head} (${items.length}): ${items[0]}`).replace(/\s+/g, ' ').slice(0, 140);
}

/** Each fact the reviewer's follow-ups carry, deduplicated, one line each. */
export function otherNoticed(review: CheckedReview): string[] {
  return [...new Set((review.review?.followUps ?? []).map((x) => oneLine(redactEmails(x), 300)))];
}

export interface CheckRow {
  mark: string;
  label: string;
  result: string;
}

const passedChecks = (cs: Check[]): boolean => cs.length > 0 && cs.every((c) => c.passed);

/** The compact table of what was checked: plain labels and counts. */
export function checkRows(evidence: EvidenceManifest, plan?: Plan): CheckRow[] {
  const rows: CheckRow[] = [];
  const g = evidence.repro.grade;
  // A reproduction is a bug-fix idea: say nothing about it for a change that is not a bug fix and did not need one.
  if (!(g === 'R0' && plan && plan.kind !== 'bug')) {
    rows.push(
      g === 'R2'
        ? { mark: '✅', label: 'Bug reproduced', result: 'on the running app before the fix; gone after it' }
        : g === 'R1'
        ? { mark: '✅', label: 'Bug reproduced', result: 'by a failing test before the fix; passes after (not on the running app)' }
        : { mark: '➖', label: 'Bug reproduced', result: 'no automatic reproduction' },
    );
  }
  const notApplicable: string[] = [];
  for (const l of evidence.levels) {
    const label = l.level === 'L0' ? 'Build and static checks' : l.level === 'L1' ? 'Unit tests' : l.level === 'L2' ? 'Contracts between repos' : l.level === 'L3' ? 'Changed service, others mocked' : 'Full stack, synthetic data';
    if (l.status === 'passed') {
      const pg = l.checks.filter((c) => /^P\d?:/.test(c.id));
      rows.push({ mark: '✅', label, result: pg.length > 0 && passedChecks(pg) ? 'passed (including real-Postgres tests)' : 'passed' });
    } else if (l.status === 'failed') rows.push({ mark: '❌', label, result: `FAILED: ${oneLine(l.checks.filter((c) => !c.passed).map((c) => plainCheckId(c.id)).join(', ') || 'failed', 120)}` });
    else if (l.status === 'not_applicable') notApplicable.push(label);
    else rows.push({ mark: '➖', label, result: `not run${l.note ? ` (${oneLine(plainText(l.note), 100)})` : ''}` });
  }
  // Levels that do not apply say so once, not once each.
  if (notApplicable.length > 0) rows.push({ mark: '➖', label: notApplicable.join('; '), result: notApplicable.length === 1 ? 'does not apply to this change' : 'do not apply to this change' });
  const s = evidence.sealed;
  if (s.notApplicable) {
    /* nothing to say: there is no stack for hidden cases to run against */
  } else if (s.status === 'did_not_run') rows.push({ mark: '➖', label: 'Hidden cases', result: `did not run${s.reason ? ` (${oneLine(plainText(s.reason), 100)})` : ''}` });
  else if (s.failedCases.length > 0) rows.push({ mark: '❌', label: 'Hidden cases', result: `${s.passed} of ${s.total} pass` });
  else rows.push({ mark: '✅', label: 'Hidden cases', result: `${s.passed} of ${s.total} pass` });
  const a = evidence.acceptance;
  if (a && a.total > 0) rows.push(a.status === 'passed' ? { mark: '✅', label: 'Your acceptance cases', result: `${a.passed} of ${a.total} pass` } : a.status === 'failed' ? { mark: '❌', label: 'Your acceptance cases', result: `${a.passed} of ${a.total} pass` } : { mark: '➖', label: 'Your acceptance cases', result: 'did not run' });
  const cr = evidence.criteria;
  if (cr) rows.push(cr.status === 'passed' ? { mark: '✅', label: 'Acceptance criteria', result: 'each maps to a test or story' } : { mark: '👀', label: 'Acceptance criteria', result: oneLine(plainText(cr.rows.filter((x) => x.how === 'none' || x.how === 'waived').map((x) => `#${x.n} ${x.detail}`).join('; ') || cr.status), 160) });
  const v = evidence.visual;
  if (v) rows.push(v.cases.length === 0 ? { mark: '➖', label: 'Design comparison', result: 'did not run' } : v.status === 'passed' ? { mark: '✅', label: 'Design comparison', result: 'the render matches the reference' } : { mark: '👀', label: 'Design comparison', result: `${v.status}; look at the images` });
  for (const sc of evidence.security?.repos ?? []) {
    if (sc.unsupported || !sc.diff) rows.push({ mark: '➖', label: `Vulnerability scan (${sc.repo})`, result: 'not available' });
    else if (sc.notScanned && sc.notScanned.length > 0) rows.push({ mark: '👀', label: `Vulnerability scan (${sc.repo})`, result: `${sc.before.length} known before, ${sc.after.length} after; ${sc.notScanned.length} part${sc.notScanned.length === 1 ? '' : 's'} could not be scanned` });
    else rows.push({ mark: '✅', label: `Vulnerability scan (${sc.repo})`, result: `${sc.before.length} known before, ${sc.after.length} after (fixed ${sc.diff.fixed.length}, new ${sc.diff.introduced.length})` });
  }
  if (evidence.browser && evidence.browser.expectedIgnored > 0) rows.push({ mark: '➖', label: 'Browser errors', result: `expected, ignored: ${evidence.browser.expectedIgnored}` });
  return rows;
}
