import { z } from 'zod';

/**
 * What the ticket asks for, one testable sentence each. The investigator writes them from the ticket text, so the list is
 * fixed before any code exists and the coder cannot shrink it. `source` quotes the ticket phrase each one came from.
 */
/**
 * A plain constraint on the patch that the plane can check from git alone, with no test: files that must not change, files that are the
 * only ones allowed to change, no dependency manifest or lock file touched, no email address added. A closed list on purpose.
 * The investigator may tag a requirement with one; the plane computes whether it holds from the verified commits and never takes the
 * tag as proof.
 */
export const ConstraintSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('no-change'), paths: z.array(z.string().min(1).max(200)).min(1).max(20) }),
  z.object({ kind: z.literal('only-change'), paths: z.array(z.string().min(1).max(200)).min(1).max(20) }),
  z.object({ kind: z.literal('no-dependency-change') }),
  z.object({ kind: z.literal('no-email-added') }),
]);
export type Constraint = z.infer<typeof ConstraintSchema>;

export const RequirementSchema = z.object({
  id: z.string().regex(/^R-\d{1,2}$/, 'a requirement id looks like R-1'),
  text: z.string().min(1).max(300),
  source: z.string().max(300).default(''),
  /** Optional: set only for a requirement that is a constraint on the patch itself (see ConstraintSchema). */
  constraint: ConstraintSchema.optional(),
});
export type Requirement = z.infer<typeof RequirementSchema>;

/**
 * The coder's claim about what proves a requirement. A claim only: the plane decides whether it holds (see
 * `decideRequirements`), and an unconfirmed claim is shown as "claimed only".
 */
export const ProofClaimSchema = z.object({
  requirement: z.string().regex(/^R-\d{1,2}$/),
  kind: z.enum(['test', 'journey', 'acceptance', 'diff']),
  /** A test as `path::test name` (or just `path`), a journey or case name, or the path of a changed file. */
  where: z.string().min(1).max(300),
});
export type ProofClaim = z.infer<typeof ProofClaimSchema>;
