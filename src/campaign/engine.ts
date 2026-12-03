import type { Ticket } from '../intake/tracker.js';
import { lintCampaign } from './lint.js';
import type { Campaign, CampaignState, Rehearsal, StepState } from './model.js';

const now = (): string => new Date().toISOString();

export function newCampaign(campaign: Campaign): CampaignState {
  return { campaign, status: 'draft', steps: campaign.steps.map((): StepState => ({ status: 'pending' })), history: [{ at: now(), event: 'drafted' }], createdAt: now() };
}

/** `MIG-1` step 2 becomes ticket `MIG1S2-1`: a valid ticket id the file tracker and the queue already handle. */
export const stepTicketId = (campaignId: string, step: number, attempt = 1): string => `${stepIdPrefix(campaignId)}S${step + 1}-${attempt}`;

/** What a campaign id contributes to its step ticket ids (`MIG-1` gives `MIG1`). Two campaigns with the same prefix would share tickets. */
export const stepIdPrefix = (campaignId: string): string => campaignId.replace('-', '');

/** The index of the first step that is not finished, or -1 when every step is. */
export function currentStep(s: CampaignState): number {
  return s.steps.findIndex((x) => x.status !== 'accepted' && x.status !== 'done-by-hand');
}

const log = (s: CampaignState, event: string): void => {
  s.history.push({ at: now(), event });
};

export function approve(s: CampaignState, opts: { force?: boolean; rehearsable?: ReadonlySet<string> } = {}): void {
  if (s.status !== 'draft') throw new Error(`campaign ${s.campaign.id} is ${s.status}, not a draft`);
  const { problems } = lintCampaign(s.campaign, { rehearsable: opts.rehearsable });
  if (problems.length > 0 && !opts.force) throw new Error(`campaign ${s.campaign.id} has problems the owner should read first:\n${problems.map((p) => `- ${p}`).join('\n')}\nFix the plan, or approve with --force if you know why they are fine.`);
  s.status = 'running';
  log(s, 'approved by the owner; starting');
}

export function pause(s: CampaignState, why: string): void {
  if (s.status === 'done' || s.status === 'aborted') return;
  s.status = 'paused';
  s.pausedBecause = why;
  log(s, `paused: ${why}`);
}

/** A step starting over: a new attempt number, no ticket yet, and a note of the ticket the last attempt ran under. */
function nextAttempt(old: StepState): StepState {
  const previous = old.ticketKey ?? old.ticket;
  return { status: 'pending', attempt: (old.attempt ?? 1) + 1, ...(previous ? { previousTicket: previous } : {}) };
}

export function resume(s: CampaignState): void {
  if (s.status !== 'paused') throw new Error(`campaign ${s.campaign.id} is ${s.status}, not paused`);
  const i = currentStep(s);
  // A failed step starts again when the owner resumes; the step ticket is re-run as a new attempt by the caller.
  // A new attempt number means a new ticket id: re-running the old id would replay its recorded failure instead of trying again.
  if (i >= 0 && s.steps[i]!.status === 'failed') s.steps[i] = nextAttempt(s.steps[i]!);
  s.status = 'running';
  s.pausedBecause = undefined;
  log(s, 'resumed by the owner');
}

/**
 * The owner closed the step's pull request without merging (for example because the reviewer asked for more than the agent could
 * give). The step starts again as a new attempt, under a new ticket id, so the earlier run is not replayed.
 */
export function redo(s: CampaignState): void {
  const i = currentStep(s);
  if (i < 0 || s.steps[i]!.status !== 'in-review') throw new Error(`campaign ${s.campaign.id} has no step waiting for review to redo`);
  s.steps[i] = nextAttempt(s.steps[i]!);
  if (s.status === 'paused') s.status = 'running';
  s.pausedBecause = undefined;
  log(s, `step ${i + 1} sent back to run again (its pull request was closed without merging)`);
}

export function abort(s: CampaignState, why: string): void {
  s.status = 'aborted';
  s.pausedBecause = why;
  log(s, `aborted: ${why}`);
}

/**
 * What the campaign needs next: start step `i` (write its ticket, queue it), wait, or stop for a person. An irreversible
 * step is never started by the factory.
 */
export type Next = { do: 'start'; step: number } | { do: 'wait'; why: string } | { do: 'person'; why: string } | { do: 'finish' };

export function next(s: CampaignState): Next {
  if (s.status === 'draft') return { do: 'person', why: 'the plan is waiting for the owner to approve it' };
  if (s.status === 'paused') return { do: 'person', why: s.pausedBecause ?? 'paused' };
  if (s.status === 'done' || s.status === 'aborted') return { do: 'wait', why: s.status };
  const i = currentStep(s);
  if (i < 0) return { do: 'finish' };
  const st = s.steps[i]!;
  const step = s.campaign.steps[i]!;
  if (step.irreversible && st.status === 'pending') {
    const r = st.rehearsal;
    const rehearsal = !step.rehearse ? '' : r?.ok ? ' (rehearsed on the synthetic seed: passed)' : r ? ` (the rehearsal failed: ${r.detail.slice(0, 160)})` : ' (not rehearsed yet)';
    return { do: 'person', why: `step ${i + 1} ("${step.title}") is irreversible: a person must do it${rehearsal}, then run \`factory campaign done-by-hand ${s.campaign.id}\`` };
  }
  if (st.status === 'pending') return { do: 'start', step: i };
  if (st.status === 'in-review') return { do: 'person', why: `step ${i + 1} ("${step.title}") has a pull request waiting for the owner; merge it, then run \`factory campaign advance ${s.campaign.id}\`` };
  if (st.status === 'failed') return { do: 'person', why: `step ${i + 1} failed: ${st.note ?? 'see the ticket'}` };
  return { do: 'wait', why: `step ${i + 1} is running` };
}

/** The ticket for step `i`: the step's task, the campaign's goal and invariants, and what the earlier steps did. */
export function stepTicket(s: CampaignState, i: number): Ticket {
  const c = s.campaign;
  const step = c.steps[i]!;
  const earlier = c.steps.slice(0, i).map((x, n) => `${n + 1}. ${x.title}: ${s.steps[n]!.status}${s.steps[n]!.ticket ? ` (${s.steps[n]!.ticket})` : ''}`);
  const invariants = c.invariants.map((v) => `- ${v.name}: \`${v.command}\` in ${v.repo} must still exit 0`);
  return {
    id: s.steps[i]!.ticketKey ?? stepTicketId(c.id, i, s.steps[i]!.attempt ?? 1),
    // Short on purpose: it becomes the pull request's title. The campaign's own (often long) title is one line in the description.
    title: `Step ${i + 1} of ${c.steps.length}: ${step.title} (${c.id})`,
    description: [
      `This is step ${i + 1} of ${c.steps.length} of campaign ${c.id}: ${c.title.length > 160 ? `${c.title.slice(0, 157).replace(/\s+\S*$/, '')}…` : c.title}.`,
      `Campaign goal: ${c.goal}`,
      '',
      '## This step',
      step.task,
      step.dependsOn.length ? `\nThis step builds on step${step.dependsOn.length > 1 ? 's' : ''} ${step.dependsOn.join(', ')}, which ${step.dependsOn.length > 1 ? 'are' : 'is'} already merged.` : '',
      '',
      earlier.length ? `## Earlier steps (already merged)\n${earlier.join('\n')}` : '',
      invariants.length ? `## Must keep working after this step\n${invariants.join('\n')}` : '',
      '',
      'Do only this step. The later steps are separate tickets. If this step cannot be done without changing something outside it, say so in the plan instead of widening the change.',
    ]
      .filter((l) => l !== '')
      .join('\n'),
    kind: step.kind,
    labels: ['factory', `campaign:${c.id}`],
  };
}

/** The owner says the current step's pull request is merged and the invariants hold: move on. */
export function accept(s: CampaignState): number {
  const i = currentStep(s);
  if (i < 0 || s.steps[i]!.status !== 'in-review') throw new Error(`campaign ${s.campaign.id} has no step waiting for review`);
  if (needsRehearsal(s, i)) throw new Error(`step ${i + 1} is marked for rehearsal and has not passed it. Run \`factory campaign rehearse ${s.campaign.id}\` first.`);
  s.steps[i]!.status = 'accepted';
  s.steps[i]!.at = now();
  log(s, `step ${i + 1} accepted`);
  if (currentStep(s) < 0) log(s, 'every step is accepted; waiting for the done checks');
  return i;
}

/** Whether step `i` still needs a passing rehearsal before it can count: it is marked `rehearse` and the last rehearsal did not pass. */
export const needsRehearsal = (s: CampaignState, i: number): boolean => Boolean(s.campaign.steps[i]?.rehearse) && s.steps[i]?.rehearsal?.ok !== true;

export function recordRehearsal(s: CampaignState, i: number, r: Rehearsal): void {
  s.steps[i]!.rehearsal = r;
  log(s, `step ${i + 1} rehearsal ${r.ok ? 'passed' : 'failed'}: ${r.detail.slice(0, 160)}`);
}

export function doneByHand(s: CampaignState): number {
  const i = currentStep(s);
  if (i < 0 || !s.campaign.steps[i]!.irreversible || s.steps[i]!.status !== 'pending') throw new Error(`campaign ${s.campaign.id} is not waiting for an irreversible step`);
  if (needsRehearsal(s, i)) throw new Error(`step ${i + 1} must pass its rehearsal on the synthetic seed first${s.steps[i]!.rehearsal ? ` (the last one failed: ${s.steps[i]!.rehearsal!.detail})` : ''}. Run \`factory campaign rehearse ${s.campaign.id}\`.`);
  s.steps[i]!.status = 'done-by-hand';
  s.steps[i]!.at = now();
  log(s, `step ${i + 1} done by hand`);
  return i;
}

export function finish(s: CampaignState): void {
  s.status = 'done';
  log(s, 'done: every step accepted and every done check passed');
}

export function render(s: CampaignState): string {
  const c = s.campaign;
  const lines = [`${c.id}: ${c.title} [${s.status}${s.pausedBecause ? `: ${s.pausedBecause}` : ''}]`, `  goal: ${c.goal}`, `  repos: ${c.repos.join(', ')}`];
  c.steps.forEach((step, i) => lines.push(`  ${i + 1}. ${step.irreversible ? '[person] ' : ''}${step.title}: ${s.steps[i]!.status}${s.steps[i]!.ticket ? ` (${s.steps[i]!.ticket})` : ''}${s.steps[i]!.note ? ` - ${s.steps[i]!.note}` : ''}`));
  if (c.invariants.length) lines.push(`  invariants: ${c.invariants.map((v) => v.name).join(', ')}`);
  const n = next(s);
  lines.push(`  next: ${n.do === 'start' ? `start step ${n.step + 1}` : n.do === 'finish' ? 'run the done checks' : n.why}`);
  return lines.join('\n');
}
