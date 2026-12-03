import { z } from 'zod';

const ID = /^[A-Za-z][A-Za-z0-9]*-\d+$/;

/**
 * A campaign is a multi-step change (a migration, a rollout of a new pattern) run as a series of ordinary tickets, one
 * per step, with a person's checkpoint between steps. The plan is approved by the owner first; each step's pull request
 * is reviewed and merged by the owner before the next step starts.
 */
export const StepSchema = z.object({
  title: z.string().min(1),
  /** What this step must change. It becomes the step ticket's description. */
  task: z.string().min(1),
  repo: z.string().optional(),
  kind: z.enum(['bug', 'feature', 'chore']).default('chore'),
  /**
   * A step the factory must never run: a data migration, a schema change on a real database, a deploy. The campaign pauses
   * there until a person does it and says so (`factory campaign done-by-hand`).
   */
  irreversible: z.boolean().default(false),
  /**
   * Earlier steps (numbered from 1) this one builds on. Steps run strictly in order, so this does not change when anything
   * runs; it says what the owner can rely on when reading a step, and it is checked: a step may not depend on a later one.
   */
  dependsOn: z.array(z.number().int().positive()).max(10).default([]),
  /**
   * Run the repo's own `commands.rehearse` against the synthetic seed before this step counts, in a container with no network
   * and no production access. An `irreversible` step must be rehearsed: a person should not be the first to try it. The factory
   * runs the command the owner wrote; it does not write migrations.
   */
  rehearse: z.boolean().default(false),
});

export const InvariantSchema = z.object({
  name: z.string().min(1),
  repo: z.string(),
  /** Run in the repo's toolchain container on its default branch. Exit 0 means the invariant holds. */
  command: z.string().min(1),
});

export const CampaignSchema = z.object({
  id: z.string().regex(ID, 'a campaign id must look like MIG-1'),
  title: z.string().min(1),
  /** What done means, as a sentence a person can check. */
  goal: z.string().min(1),
  repos: z.array(z.string()).min(1),
  /** Checked before the campaign starts and after every step. The campaign pauses if one that held now fails. */
  invariants: z.array(InvariantSchema).default([]),
  /** A command per repo that exits 0 only when the whole campaign is finished (for example: no uses of the old API remain). */
  doneChecks: z.array(InvariantSchema).default([]),
  steps: z.array(StepSchema).min(1).max(40),
});
export type Campaign = z.infer<typeof CampaignSchema>;

export type CampaignStatus = 'draft' | 'running' | 'paused' | 'done' | 'aborted';
export type StepStatus = 'pending' | 'running' | 'in-review' | 'accepted' | 'done-by-hand' | 'failed';

/** What the last rehearsal of a step found. The detail is the command's last lines, scrubbed. */
export interface Rehearsal {
  ok: boolean;
  at: string;
  detail: string;
}

export interface StepState {
  status: StepStatus;
  /** Which try this is (1 when absent). A failed step the owner resumes gets a new ticket, because a ticket's recorded steps are replayed, never redone. */
  attempt?: number;
  rehearsal?: Rehearsal;
  ticket?: string;
  /**
   * Under Jira the step's issue is created once and its key recorded here BEFORE the step is queued, so a crash or a restart reuses
   * the issue and never makes a second one. Absent under the file tracker, where the ticket id is derived (`stepTicketId`).
   */
  ticketKey?: string;
  /** The ticket (or Jira key) the previous attempt of this step ran under, so a new attempt's issue can say what it replaces. */
  previousTicket?: string;
  jobId?: number;
  note?: string;
  at?: string;
}

export interface CampaignState {
  campaign: Campaign;
  status: CampaignStatus;
  pausedBecause?: string;
  steps: StepState[];
  history: { at: string; event: string }[];
  createdAt: string;
  /** Counts saves. The store refuses a save made from a copy older than the file, so two writers cannot overwrite each other. */
  rev?: number;
}
