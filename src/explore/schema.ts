import { z } from 'zod';

const ID = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
const text = (max: number) => z.string().min(1).max(max);

/**
 * What the explorer writes about one ticket. It is untrusted until `exploreTickets` has checked it against the code: the
 * tag is a claim, and `easy-call` is only kept when the evidence behind it can be found.
 */
export const ExplorationSchema = z.object({
  ticket: z.string().regex(ID),
  /**
   * `easy-call`: the right change is clear and nobody would argue with any decision in it.
   * `needs-a-human`: someone must decide something first, or the ticket's claims did not hold up.
   * `blocked`: waiting on something outside the repositories or on the reporter.
   */
  tag: z.enum(['easy-call', 'needs-a-human', 'blocked']),
  reason: text(400),
  /** The oldest ticket in the batch that is the same bug or root cause, judged from the code and not the wording. */
  duplicateOf: z.string().regex(ID).optional(),
  /** True when the change cannot be undone by reverting a commit: a migration, a deploy, a data change. */
  oneWayDoor: z.boolean(),
  /** What the explorer checked in the code. Each entry names a place that can be looked at. */
  evidence: z
    .array(
      z.object({
        claim: text(300),
        repo: text(80),
        file: text(300),
        line: z.number().int().positive().optional(),
        /** Whether the code agrees with what the ticket says. */
        held: z.boolean(),
      }),
    )
    .max(12)
    .default([]),
  /** The two or three places a change would touch. A schema change or migration goes first. */
  blastRadius: z.array(text(300)).max(6).default([]),
  /** What a person has to settle. An empty list is a claim, and is checked against the tag. */
  openQuestions: z.array(text(300)).max(8).default([]),
});
export type Exploration = z.infer<typeof ExplorationSchema>;

export const ExplorationBatchSchema = z.object({ explorations: z.array(ExplorationSchema).max(40) });
export type ExplorationBatch = z.infer<typeof ExplorationBatchSchema>;
