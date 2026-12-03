import { choiceAttention, choiceLine, type PlaybookChoiceRecord } from '../agents/playbook-choice.js';
import type { Ticket } from '../intake/tracker.js';
import type { RequestNote } from '../mcp/requests.js';
import { renderRecap } from '../primitives/recap.js';
import { redactEmails } from '../util/pii.js';
import type { Plan } from '../plan/schema.js';
import type { CheckedReview } from '../review/reviewer.js';
import type { AgentNote, EvidenceManifest } from '../verify/evidence.js';
import { LEVEL_MEANING, REPRO_MEANING } from '../verify/ladder.js';
import { attention, attentionFull, capAtWord, checkRows, firstSentence, flaggedStatusText, kindTag, oneLine, otherNoticed, resultLines } from './plain.js';
import { requirementBanner, requirementsSection } from './requirements-section.js';
import { summarise } from '../verify/requirements.js';
import { type EvidenceLinks } from './evidence-section.js';
import { evidenceBlock, journeyNames } from './evidence-readout.js';
import { agentSteps, machineSteps, verifySection } from './verify-steps.js';

export interface PrSetMember {
  repo: string;
  number: number;
  branch: string;
  /** The commit the plane verified. The evidence in this PR was recorded for it. */
  headSha: string;
  /** The commit the factory added on top of it, holding only the evidence folder. The PR's head when set. */
  evidenceSha?: string;
}

export interface RenderInput {
  ticket: Ticket;
  plan: Plan;
  evidence: EvidenceManifest;
  review: CheckedReview;
  members: PrSetMember[];
  mergeOrder: string[];
  claims: Record<string, AgentNote | null>;
  /** The files each repo's patch touches, for the "what changed" list. Absent in older callers. */
  changes?: Record<string, FileChange[]>;
  /** Said under the review when commits were added after it was written (see `republish`). */
  reviewNote?: string;
  /** Per repo: the evidence the factory put in the branch's evidence folder, shown inline. Absent when evidence is off or there is none. */
  evidenceFolder?: Record<string, EvidenceLinks>;
  /** How the playbook was chosen for this ticket (agent, label, control label or ticket kind). Absent in older callers and logs. */
  playbookChoice?: PlaybookChoiceRecord;
  /** What the agents asked the engine to look up, and what became of each request (decisions only, never the data). */
  agentRequests?: RequestNote[];
  /** Repos the caller knows have a UI stack. A change to one needs a screenshot and a recording of the changed screen. Absent: the files and the ticket decide. */
  uiRepos?: string[];
}

const inline = (t: string, max = 120): string => redactEmails(t.replace(/\s+/g, ' ').replace(/[`|]/g, "'").trim()).slice(0, max);

/** One line in "Needs your eye" for each request that was declined or whose result could not be shown. */
export function requestAttention(notes: RequestNote[] | undefined): string[] {
  const out: string[] = [];
  for (const n of notes ?? []) {
    const at = `The agent asked to look at ${inline(n.source, 40)} for ${inline(n.ref)}`;
    if (n.decision === 'declined' || n.code === 'not-approved') out.push(`${at}; not approved.`);
    else if (n.code === 'approval-needed') out.push(`${at}; it needed your approval, which could not be asked for at that point.`);
    else if (n.code === 'withheld') out.push(`${at}; withheld: could not scrub.`);
  }
  return out;
}

/** The folded "Technical details" lines: every request, its decision and the size of what was shown. */
export function requestDetails(notes: RequestNote[] | undefined): string[] {
  return (notes ?? []).map((n) => `- ${n.role}: ${inline(n.source, 40)} for ${inline(n.ref)}: ${n.decision === 'fetched' ? `looked up, ${n.chars ?? 0} characters shown after scrubbing` : n.code ? `${n.decision} (${n.code})` : n.decision}`);
}

const ICON = { passed: 'passed', failed: 'FAILED', not_run: 'not run', not_applicable: 'not applicable' } as const;

const GATE_WORDS = { pass: 'passed', flagged: 'needs review', fail: 'failed' } as const;

/** A pull request title is at most this many characters; the long text belongs in the body. */
export const MAX_TITLE = 100;

export function prTitle(ticket: Ticket, repo: string, evidence: EvidenceManifest): string {
  const head = `[${ticket.id}] `;
  const tail = ` (${repo}) · ${GATE_WORDS[evidence.gate]}`;
  return `${head}${capAtWord(ticket.title, Math.max(20, MAX_TITLE - head.length - tail.length))}${tail}`;
}

export interface FileChange {
  path: string;
  added: number;
  removed: number;
  /** `new`, `deleted` or `binary` when it is one of those. */
  note?: string;
}

/** The files a unified diff touches, with line counts. */
export function fileChanges(patch: string): FileChange[] {
  const out: FileChange[] = [];
  let cur: FileChange | null = null;
  for (const line of patch.split('\n')) {
    const head = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (head) {
      cur = { path: head[2]!, added: 0, removed: 0 };
      out.push(cur);
    } else if (cur) {
      if (line.startsWith('new file mode')) cur.note = 'new';
      else if (line.startsWith('deleted file mode')) cur.note = 'deleted';
      else if (line.startsWith('Binary files') || line.startsWith('GIT binary patch')) cur.note = 'binary';
      else if (line.startsWith('+') && !line.startsWith('+++')) cur.added++;
      else if (line.startsWith('-') && !line.startsWith('---')) cur.removed++;
    }
  }
  return out;
}

const LEVEL_PLAIN: Record<string, string> = {
  L0: 'Builds and static checks',
  L1: 'Unit tests',
  L2: 'Contracts between repos',
  L3: 'Changed service with the others mocked',
  L4: 'Full stack with synthetic data',
};

/** One plain-language line per thing that was checked, with a mark a reader can scan. */
export function checklist(evidence: EvidenceManifest): string[] {
  const out: string[] = [];
  const r = evidence.repro;
  if (r.grade === 'R2') out.push('✅ The bug was reproduced on the running app before the fix, and is gone after it');
  else if (r.grade === 'R1') out.push('✅ New tests fail before the fix and pass after it (not reproduced on the running app)');
  else out.push('➖ No automatic reproduction of the problem');
  for (const l of evidence.levels) {
    const name = LEVEL_PLAIN[l.level] ?? l.level;
    if (l.status === 'passed') out.push(`✅ ${name}`);
    else if (l.status === 'failed') out.push(`❌ ${name}: ${oneLine(l.checks.filter((c) => !c.passed).map((c) => c.id).join(', ') || 'failed', 120)}`);
    else if (l.status === 'not_applicable') out.push(`➖ ${name}: does not apply to this change`);
    else out.push(`➖ ${name}: not run${l.note ? ` (${oneLine(l.note, 100)})` : ''}`);
  }
  const s = evidence.sealed;
  if (s.notApplicable) out.push('➖ Hidden cases: not applicable');
  else if (s.status === 'did_not_run') out.push(`➖ Hidden cases did not run${s.reason ? ` (${oneLine(s.reason, 100)})` : ''}`);
  else if (s.failedCases.length > 0) out.push(`❌ Hidden cases: ${s.passed} of ${s.total} pass`);
  else out.push(`✅ ${s.passed} of ${s.total} hidden cases pass`);
  const a = evidence.acceptance;
  if (a && a.total > 0) out.push(a.status === 'passed' ? `✅ ${a.passed} of ${a.total} of your acceptance cases pass` : a.status === 'failed' ? `❌ Your acceptance cases: ${a.passed} of ${a.total} pass` : '➖ Your acceptance cases did not run');
  const cr = evidence.criteria;
  if (cr) out.push(cr.status === 'passed' ? '✅ Every acceptance criterion maps to a test or story' : `👀 Acceptance criteria: ${oneLine(cr.rows.filter((x) => x.how === 'none' || x.how === 'waived').map((x) => `#${x.n} ${x.detail}`).join('; ') || cr.status, 220)}`);
  const v = evidence.visual;
  if (v) out.push(v.cases.length === 0 ? '➖ Design comparison did not run' : v.status === 'passed' ? '✅ The render matches the reference design' : `👀 Design comparison: ${v.status}; look at the images`);
  for (const sc of evidence.security?.repos ?? []) {
    if (sc.unsupported || !sc.diff) out.push(`➖ Vulnerability scan of ${sc.repo} was not available`);
    else if (sc.notScanned && sc.notScanned.length > 0) out.push(`👀 Vulnerability scan of ${sc.repo}: ${sc.before.length} known before, ${sc.after.length} after, but ${sc.notScanned.length} part${sc.notScanned.length === 1 ? '' : 's'} of the repo could not be scanned`);
    else out.push(`✅ Vulnerability scan of ${sc.repo}: ${sc.before.length} known before, ${sc.after.length} after`);
  }
  return out;
}

const VERDICT: Record<string, { mark: string; head: string }> = {
  pass: { mark: '✅', head: 'Passed verification' },
  flagged: { mark: '👀', head: 'Needs your review' },
  fail: { mark: '❌', head: 'Failed verification' },
};

export function evidenceSection(evidence: EvidenceManifest): string {
  const lines: string[] = [];
  lines.push(`**Evidence level reached: ${evidence.reached}** (target ${evidence.target}). **Reproduction: ${evidence.repro.grade}**, ${REPRO_MEANING[evidence.repro.grade]}.`);
  // "Reached" stops at the first level that is not green. Say what passed above it, so a red lower level is not read as nothing working.
  const order = ['L0', 'L1', 'L2', 'L3', 'L4'];
  const above = evidence.levels.filter((l) => l.status === 'passed' && order.indexOf(l.level) > order.indexOf(evidence.reached === 'none' ? '' : evidence.reached)).map((l) => l.level);
  if (above.length > 0) lines.push(`Levels that passed above a lower level that did not: ${above.join(', ')}.`);
  lines.push(`Gate: **${evidence.gate}**.`);
  lines.push('');
  lines.push('| Level | Meaning | Result | Checks run by the verification plane |');
  lines.push('|---|---|---|---|');
  for (const l of evidence.levels) {
    const checks = l.checks.map((c) => `\`${c.id}\` ${c.passed ? 'exit 0' : `exit ${c.exitCode}`}`).join('<br>') || (l.note ?? '');
    lines.push(`| ${l.level} | ${LEVEL_MEANING[l.level].meaning} | ${ICON[l.status]} | ${checks} |`);
  }
  lines.push('');
  lines.push(`Reproduction detail: ${evidence.repro.detail}`);
  const s = evidence.sealed;
  lines.push(
    s.notApplicable
      ? 'Sealed cases: not applicable (no repo in this workspace has a stack).'
      : s.status === 'did_not_run'
      ? `Sealed cases: **did NOT run**${s.reason ? ` (${s.reason})` : ''}.`
      : `Sealed cases: ${s.passed} of ${s.total} passed${s.failedCases.length ? `; failed: ${s.failedCases.map((n) => `#${n}`).join(', ')}` : ''}.`,
  );
  for (const r of evidence.security?.repos ?? []) {
    if (r.unsupported || !r.diff) lines.push(`Vulnerability scan of ${r.repo}: **not available** (${r.unsupported ?? 'no result'}).`);
    else lines.push(`Vulnerability scan of ${r.repo} (same scanner, base then candidate): ${r.before.length} known before, ${r.after.length} after; fixed ${r.diff.fixed.length}${r.diff.fixed.length ? ` (${r.diff.fixed.slice(0, 6).map((x) => `${x.id} in ${x.package}`).join(', ')})` : ''}, introduced ${r.diff.introduced.length}, remaining ${r.diff.remaining.length}.${r.notScanned && r.notScanned.length > 0 ? ` **Not scanned:** ${r.notScanned.join('; ')}.` : ''}`);
  }
  const a = evidence.acceptance;
  if (a && a.total > 0) lines.push(a.status === 'did_not_run' ? `Acceptance cases (written by the owner): **did NOT run**${a.reason ? ` (${a.reason})` : ''}.` : `Acceptance cases (written by the owner): ${a.passed} of ${a.total} passed${a.failedCases.length ? `; failed: ${a.failedCases.map((n) => `#${n}`).join(', ')}` : ''}.`);
  const cr = evidence.criteria;
  if (cr) lines.push(`Acceptance criteria mapped to a test or story: **${cr.status}**. ${cr.rows.map((r) => `#${r.n} ${r.how === 'none' || r.how === 'waived' ? r.detail : `${r.how} (${r.detail})`}`).join('; ')}. The plane checks that the named test or story exists, not that it is a good one; read them.`);
  const v = evidence.visual;
  if (v) {
    lines.push(v.cases.length === 0 ? `Design comparison: **did NOT run**${v.reason ? ` (${v.reason})` : ''}.` : `Design comparison (render of the story against the reference image; a guide, look at it yourself): **${v.status}**. ${v.cases.map((c) => `${c.image} vs \`${c.story}\`: ${c.detail}`).join('; ')}. Reference, render and diff are in the review bundle (\`visual/review.html\`).`);
  }
  if (evidence.flags.length > 0) {
    lines.push('');
    lines.push('**Flags**');
    for (const f of evidence.flags) lines.push(`- ${f.kind}${f.file ? ` in \`${f.repo}/${f.file}\`` : ''}: ${f.detail}`);
  }
  return lines.join('\n');
}

const GATE_WORD: Record<string, string> = { pass: 'passed', flagged: 'flagged (it needs your review)', fail: 'failed' };

/**
 * Set only when the independent reviewer asked for changes and that verdict is backed by passing evidence. `unapplied` is how many
 * of its requests the factory could have made without a decision from the owner and did not (the fix rounds ran out, or were off).
 * The review never changes the gate; this is what keeps a "passed" headline from reading as "nothing outstanding".
 */
export function reviewAskedForChanges(review: CheckedReview): { unapplied: number; comments: number } | null {
  if (!review.valid || review.review?.verdict !== 'request_changes') return null;
  return { unapplied: (review.review.fixable ?? []).length, comments: review.review.comments.length };
}

/** The line under the headline when the reviewer asked for changes; empty otherwise (an approval or no review keeps the old text). */
export function reviewBanner(gate: string, review: CheckedReview): string[] {
  const asked = reviewAskedForChanges(review);
  if (!asked) return [];
  const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : 's'}`;
  const what =
    asked.unapplied > 0
      ? `**The reviewer asked for changes that were not applied.** ${asked.unapplied === 1 ? '1 requested fix, which needs' : `${asked.unapplied} requested fixes, none of which needs`} a decision from you, ${asked.unapplied === 1 ? 'is' : 'are'} listed under "Independent review" (${plural(asked.comments, 'review comment')} in all).`
      : `**The reviewer asked for changes** that need your decision: ${plural(asked.comments, 'review comment')}, under "Independent review".`;
  return [`> ⚠ ${what}`, `> Gate: ${GATE_WORD[gate] ?? gate}. Reviewer: asked for changes. The review never changes the gate, so read it before you treat this as ready.`];
}

/**
 * Text for the commit status description (GitHub keeps 140 characters), or undefined when there is nothing to add. A flagged gate
 * says how many things need a human look and the first one, in plain words; a reviewer who asked for changes is added to a pass.
 */
export function statusNote(review: CheckedReview, evidence?: EvidenceManifest): string | undefined {
  if (evidence?.gate === 'flagged') return flaggedStatusText(evidence, review);
  const asked = reviewAskedForChanges(review);
  if (!asked) return undefined;
  return asked.unapplied > 0 ? `the reviewer asked for changes (${asked.unapplied} not applied)` : 'the reviewer asked for changes';
}

/** At most `n` sentences of a summary, up to `max` characters. */
function summaryText(text: string, n = 2, max = 360): string {
  const t = text.replace(/\s+/g, ' ').trim();
  // A sentence ends at a full stop followed by a space and a capital; "16.1.6" and "e.g. this" do not end one.
  const parts = t.split(/(?<=[.!?])\s+(?=[A-Z`([])/);
  const joined = parts.slice(0, n).join(' ').trim() || t;
  return joined.length > max ? firstSentence(t, max) : joined;
}

/** At most this many things under "Needs your eye"; the rest are listed in the folded technical details. */
export const MAX_ATTENTION = 5;

/** The one line a reader needs first: can this be merged, does it need a look, or did it fail. */
export function verdictLine(gate: string, attentionCount: number): string {
  if (gate === 'fail') return '❌ **Failed.** A check failed, so this is not ready to merge.';
  if (gate === 'pass' && attentionCount === 0) return '✅ **Merge-ready.** Every check passed and nothing needs your eye.';
  return `👀 **Needs your eye.** ${attentionCount} thing${attentionCount === 1 ? '' : 's'} to look at, listed below.`;
}

/** The one line saying which campaign a step belongs to, taken from the step ticket's own first line. */
function campaignLine(ticket: Ticket): string | null {
  const first = (ticket.description ?? '').split('\n')[0] ?? '';
  return /^This is step \d+ of \d+ of campaign /.test(first) ? capAtWord(first.replace(/\.$/, ''), 160) : null;
}

export function renderPrBody(input: RenderInput, repo: string): string {
  const { ticket, plan, evidence, review, members, mergeOrder } = input;
  const task = plan.repos.find((r) => r.name === repo);
  const v = VERDICT[evidence.gate] ?? VERDICT.flagged!;
  const lines: string[] = [];

  // 1. The answer first, in plain words: the verdict, what this does, the result, the evidence, then what a person must look at.
  // About 30 lines for a typical PR; everything long is folded below.
  // The evidence (a picture and a recording for a change a person can see, else the proof that fits) and the steps to check it by hand.
  const coderNote = input.claims[repo] ?? null;
  const steps = agentSteps(plan, coderNote);
  const ev = evidenceBlock({ ticket, plan, evidence, changes: input.changes?.[repo], links: input.evidenceFolder?.[repo], uiRepo: input.uiRepos?.includes(repo) });
  const ownFlags = [...(steps.steps.length === 0 ? ['no manual check steps were written'] : []), ...(ev.flag ? [ev.flag] : [])];
  const items = [...choiceAttention(input.playbookChoice), ...attention(evidence, review), ...requestAttention(input.agentRequests), ...ownFlags];
  const banner = [...reviewBanner(evidence.gate, review), ...requirementBanner(review)];
  lines.push(`## ${v.mark} ${kindTag(ticket, plan)}: ${capAtWord(ticket.title, 90)} (${ticket.id})`, '', verdictLine(evidence.gate, items.length), '', summaryText(plan.summary));
  const campaign = campaignLine(ticket);
  if (campaign) lines.push('', `_${campaign}._`);

  // What the change is, in one line; the full list is folded.
  const changes = input.changes?.[repo];
  if (changes && changes.length > 0) {
    const added = changes.reduce((n, c) => n + c.added, 0);
    const removed = changes.reduce((n, c) => n + c.removed, 0);
    const names = changes.slice(0, 4).map((c) => `\`${c.path}\``).join(', ');
    lines.push('', `**Changed ${changes.length} file${changes.length === 1 ? '' : 's'}** (+${added} −${removed}): ${names}${changes.length > 4 ? `, and ${changes.length - 4} more` : ''}.`);
  }
  if (banner.length) lines.push('', ...banner);
  lines.push('', '### Result', '', ...resultLines(evidence, review, plan, ticket).map((l) => `- ${l}`));

  // Evidence, then how to check it yourself (never folded): both are the part of the page a reviewer acts on.
  lines.push(...ev.lines);
  lines.push(...verifySection(steps.steps, machineSteps(evidence, plan, repo, journeyNames(input.evidenceFolder?.[repo]))));

  lines.push('', '### Needs your eye', '');
  if (items.length === 0) lines.push('Nothing outstanding.');
  else {
    for (const t of items.slice(0, MAX_ATTENTION)) lines.push(`- ${t}`);
    if (items.length > MAX_ATTENTION) lines.push(`- … and ${items.length - MAX_ATTENTION} more, listed under "Technical details".`);
  }

  // What the ticket asked for, and what shows each ask done: folded, because it is a table of every requirement.
  const asks = requirementsSection(evidence, review);
  const reqs = evidence.requirements;
  if (asks.length > 0 && reqs?.listed) {
    const sm = summarise(reqs);
    lines.push('', '<details>', `<summary>What the ticket asked for, and what shows it is done (${sm.shown} of ${sm.total} shown by the plane)</summary>`, '', ...asks.slice(2), '', '</details>');
  } else if (asks.length > 0) lines.push('', ...asks);

  // How it was checked: a compact table, plain labels and counts, folded.
  lines.push('', '<details>', '<summary>How it was checked</summary>', '', '| | Check | Result |', '| --- | --- | --- |', ...checkRows(evidence, plan).map((r) => `| ${r.mark} | ${r.label} | ${r.result.replace(/\|/g, '\\|')} |`), '', '</details>');

  // 2. Everything else, folded. Nothing here is dropped from the old layout.
  const noticed = otherNoticed(review);
  if (noticed.length > 0) lines.push('', '<details>', `<summary>Other things noticed (${noticed.length})</summary>`, '', 'Outside this change; each is for you to decide whether to turn into a ticket.', '', ...noticed.map((x) => `- ${x}`), '', '</details>');

  lines.push('', '<details>', `<summary>Reviewer's notes${review.review ? ` (${review.review.verdict === 'approve' ? 'approved' : 'asked for changes'})` : ''}</summary>`, '');
  if (input.reviewNote) lines.push(`_${input.reviewNote}_`, '');
  if (!review.review) {
    lines.push(`The review could not be used: ${review.problems.join('; ')}`);
  } else {
    lines.push(`**${review.review.verdict === 'approve' ? 'Approved' : 'Asked for changes'}**${review.valid ? '' : ' (not backed by passing evidence)'}.`, '');
    for (const c of review.review.comments) lines.push(`- ${c}`);
    // Fixes the reviewer called free of any decision that were not applied (the fix rounds ran out, or were off). An older log
    // has no `fixable` field at all, hence the default.
    const unapplied = review.review.verdict === 'request_changes' ? (review.review.fixable ?? []) : [];
    if (unapplied.length > 0) lines.push('', 'Requested fixes that were not applied (none needs a decision from you):', ...unapplied.slice(0, 8).map((f) => `- ${oneLine(f, 300)}`));
    lines.push('', `Rests on: ${review.review.reliedOn.map((id) => `\`${id}\``).join(', ') || 'nothing cited'}`);
  }
  lines.push('', '</details>');

  if (changes && changes.length > 0) {
    lines.push('', '<details>', `<summary>Files changed (${changes.length})</summary>`, '');
    for (const c of changes.slice(0, 40)) lines.push(`- \`${c.path}\` ${c.note === 'binary' ? '(binary)' : `+${c.added} −${c.removed}${c.note ? ` (${c.note})` : ''}`}`);
    if (changes.length > 40) lines.push(`- … and ${changes.length - 40} more files`);
    lines.push('', '</details>');
  }

  lines.push('', '<details>', '<summary>Technical details (levels, check ids, raw flags, durations)</summary>', '', '### Evidence', '', evidenceSection(evidence));
  if (input.playbookChoice) lines.push('', '#### How the playbook was chosen', '', `- ${choiceLine(input.playbookChoice)}`, ...input.playbookChoice.notes.map((n) => `- ${n}`));
  const full = [...choiceAttention(input.playbookChoice), ...attentionFull(evidence, review), ...requestAttention(input.agentRequests), ...ownFlags];
  if (full.length > Math.min(items.length, MAX_ATTENTION)) lines.push('', '#### Everything that needs a look', '', ...full.map((t) => `- ${t}`));
  if (steps.dropped.length > 0) lines.push('', '#### Check steps left out', '', ...steps.dropped.map((n) => `- ${n}`));
  const asked = requestDetails(input.agentRequests);
  if (asked.length > 0) lines.push('', '#### Outside data the agents asked for', '', ...asked);
  lines.push('', '#### Done means', '', evidence.note.doneMeans);
  lines.push('', '#### Not proven yet', '');
  lines.push(evidence.note.notProvenYet.length ? evidence.note.notProvenYet.map((n) => `- ${n}`).join('\n') : '- Nothing outstanding at the levels above. L5 (deployed environment) is not part of this.');
  lines.push('', '</details>');

  // Where it sits in the system, computed from the diff and the repo's primitive map. Folded; its own summary says what it is.
  const recap = evidence.recap?.find((r) => r.repo === repo);
  if (recap) lines.push('', renderRecap(recap));

  lines.push('', '<details>', '<summary>Intent, root cause and the agent\'s own report</summary>', '', `**Intent.** ${plan.summary}`);
  if (task) lines.push('', `**In this repo.** ${task.task}`);
  if (plan.rootCause) lines.push('', `**Why.** ${plan.rootCause}`);
  const claim = input.claims[repo];
  if (claim) {
    lines.push('', '**Agent self-report (not verified, not counted as evidence)**', '');
    for (const sr of claim.shownBy) lines.push(`- \`${sr.command}\` reported exit ${sr.exitCode}`);
    for (const n of claim.notProvenYet) lines.push(`- Not proven: ${n}`);
  }
  lines.push('', '</details>');

  if (members.length > 1) {
    lines.push('', '### PR set', '', 'These PRs form one change. Merge all or none, in this order:', '');
    mergeOrder.forEach((name, i) => {
      const m = members.find((x) => x.repo === name);
      if (m) lines.push(`${i + 1}. ${name}#${m.number} \`${m.branch}\` at \`${m.headSha.slice(0, 12)}\`${name === repo ? ' (this PR)' : ''}`);
    });
    lines.push('', `The evidence was recorded for exactly these commits${members.some((x) => x.evidenceSha) ? ' (a branch may also carry one factory commit that adds only the evidence folder)' : ''}. Any other new commit on any branch voids it.`);
  } else {
    const m = members.find((x) => x.repo === repo);
    lines.push('', `This is the only PR for ${ticket.id}${m ? `, at \`${m.headSha.slice(0, 12)}\`` : ''}. The evidence was recorded for exactly that commit${m?.evidenceSha ? `; the branch also carries one factory commit (\`${m.evidenceSha.slice(0, 12)}\`) that adds only the evidence folder` : ''}. Any other new commit voids it.`);
  }
  lines.push('', '---', 'Opened by the factory as a draft. A person must approve these exact commits before merge.');
  return lines.filter((l, i, arr) => !(l === '' && arr[i - 1] === '')).join('\n');
}

export function renderTrackerComment(input: RenderInput): string {
  const { evidence, members } = input;
  const prs = members.map((m) => `${m.repo}#${m.number}`).join(', ');
  return [
    `Factory opened a draft PR set: ${prs}.`,
    `Evidence ${evidence.reached} (target ${evidence.target}), reproduction ${evidence.repro.grade}, gate ${evidence.gate}.`,
    ...evidence.note.notProvenYet.map((n) => `Not proven: ${n}`),
  ].join('\n');
}
