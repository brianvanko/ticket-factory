import { z } from 'zod';
import { FIGURE_IT_OUT, namesVerifiableCheck } from '../agents/playbook-choice.js';

/**
 * The investigator's choice of how to work the ticket, written into plan.json. All optional: a plan from before this, or one
 * written when the engine already knows the playbook (a label), has none. The engine, not the schema, decides whether a named
 * playbook is usable (see agents/playbook-choice.ts); the schema only rejects `figure-it-out` without a procedure that can be checked.
 */
const Line = z.string().min(1).max(400);

export const ProcedureSchema = z.object({
  /** Ordered steps, each small enough to check. */
  steps: z.array(Line).min(1).max(12),
  /** Checks the verification plane can run to show the change works: a test, a journey, a command, a probe. */
  proves: z.array(z.string().min(1).max(300)).min(1).max(6),
  wontTouch: z.array(Line).max(8).default([]),
  risks: z.array(Line).max(8).default([]),
});

export const PlaybookFields = {
  playbook: z.string().min(1).max(60).optional(),
  /** Skill names the investigator expects to matter. More than four are cut to four; the engine drops names that do not exist. */
  skills: z.array(z.string().min(1).max(60)).transform((a) => a.slice(0, 4)).optional(),
  playbookWhy: z.string().max(600).optional(),
  procedure: ProcedureSchema.optional(),
};

interface Checked {
  playbook?: string | undefined;
  procedure?: z.infer<typeof ProcedureSchema> | undefined;
  needsInfo?: string | undefined;
  campaign?: unknown;
}

/** `figure-it-out` must come with a procedure that names a check the plane can run, unless the plan only asks a question or proposes a campaign. */
export function refinePlaybookFields(plan: Checked, ctx: z.RefinementCtx): void {
  if (plan.playbook !== FIGURE_IT_OUT || plan.needsInfo || plan.campaign) return;
  if (!plan.procedure) {
    ctx.addIssue({ code: 'custom', path: ['procedure'], message: 'playbook figure-it-out needs a procedure: ordered steps, how it will be proved (proves), what it will not touch (wontTouch) and the risks' });
    return;
  }
  if (!plan.procedure.proves.some(namesVerifiableCheck)) {
    ctx.addIssue({ code: 'custom', path: ['procedure', 'proves'], message: 'the procedure names no check the verification plane can run: say which test, journey, command or probe will show the change works' });
  }
}
