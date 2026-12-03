import { z } from 'zod';
import type { Context } from '../config.js';
import { parseCriteria } from '../design/bundle.js';
import { CriterionClaimSchema, type CriterionClaim } from '../design/coverage.js';
import { latestFigma } from '../design/figma-step.js';
import type { EventLog } from '../log/eventlog.js';
import { rebuild } from '../log/state.js';
import { revKey, revision } from '../log/revision.js';
import { normalizePlan } from '../plan/dag.js';
import { PlanSchema } from '../plan/schema.js';
import { ProofClaimSchema, type ProofClaim } from '../plan/requirements.js';
import type { Ticket } from '../intake/tracker.js';
import type { VerifyInput } from './verifier.js';

const Sha = z.string().regex(/^[0-9a-f]{7,40}$/);

/**
 * Everything a verification needs besides where to write it. `factory run`, `factory verify <ID>` and the CI workflow
 * (`factory verify --request`) all build one of these and pass it through `verifyInputFrom`, so the same ticket and commits
 * get the same policy wherever they are checked.
 */
export const VerifyRequestSchema = z.object({
  ticket: z.string().min(1),
  round: z.number().int().min(0).default(0),
  plan: PlanSchema,
  repos: z.array(z.object({ name: z.string().min(1), baseSha: Sha, headSha: Sha })).min(1),
  /** Base commit of every repo of the service map. Absent: the caller fills it in (a CI run reads the default branches). */
  pinned: z.record(z.string(), Sha).optional(),
  /** The tracker's kind for the ticket: a bug needs a reproduction and a feature needs owner-written acceptance cases. */
  ticketKind: z.enum(['bug', 'feature', 'chore']).optional(),
  bump: z.object({ advisories: z.array(z.string()) }).optional(),
  design: z.array(z.object({ image: z.string(), story: z.string() })).optional(),
  /** What could not be read of the design the ticket linked (a Figma file): plain sentences that become a flag on the pull request. */
  designNotes: z.array(z.string().max(500)).max(5).optional(),
  criteria: z.object({ texts: z.array(z.string()), claims: z.array(CriterionClaimSchema) }).optional(),
  /** The coder's claims about what shows each requirement of the plan. */
  proofs: z.array(ProofClaimSchema).optional(),
});
export type VerifyRequest = z.infer<typeof VerifyRequestSchema>;

/** The dependency-bump scope a ticket carries in its labels. */
export function bumpFromLabels(labels: string[]): { advisories: string[] } | undefined {
  return labels.includes('security-bump') ? { advisories: labels.flatMap((l) => (l.startsWith('advisory:') ? [l.slice('advisory:'.length)] : [])) } : undefined;
}

/**
 * What a list of changed repos must look like before anything is checked at it. The plane walks the service map and takes
 * the first row for each repo, so a duplicate, an unknown name or a row the plan does not know about would otherwise be
 * listed in the evidence without ever being verified. Returns the problems, empty when the list is sound.
 */
export function repoRowProblems(serviceRepos: string[], planRepos: string[], rows: { name: string; baseSha: string; headSha: string }[], pinned: Record<string, string> = {}): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    if (seen.has(r.name)) problems.push(`${r.name} is listed more than once`);
    seen.add(r.name);
    if (!serviceRepos.includes(r.name)) problems.push(`${r.name} is not a repo of the service map`);
    else if (!planRepos.includes(r.name)) problems.push(`${r.name} is not in the plan`);
    const pin = pinned[r.name];
    if (pin && !(pin.startsWith(r.baseSha) || r.baseSha.startsWith(pin))) problems.push(`${r.name}: the base commit ${r.baseSha.slice(0, 12)} is not the pinned ${pin.slice(0, 12)}`);
  }
  for (const name of planRepos) if (!seen.has(name)) problems.push(`the plan changes ${name} but the request has no commits for it`);
  return problems;
}

/**
 * The one place a request becomes plane input. The plan goes through the same normalisation `run` applies (the proof the
 * ticket's kind demands is a floor the plan cannot lower), so a plan that was edited, or came in from CI, cannot ask for less.
 */
export function verifyInputFrom(ctx: Context, req: VerifyRequest, outDir: string, pinned: Record<string, string>): VerifyInput {
  const plan = normalizePlan(req.plan, ctx.serviceMap, req.ticketKind);
  const problems = repoRowProblems(Object.keys(ctx.serviceMap.repos), plan.repos.map((r) => r.name), req.repos, { ...pinned, ...req.pinned });
  if (problems.length > 0) throw new Error(`the verification request is inconsistent: ${problems.join('; ')}`);
  return {
    ticket: req.ticket,
    round: req.round,
    plan,
    repos: req.repos,
    pinned: { ...pinned, ...req.pinned },
    ...(req.ticketKind ? { ticketKind: req.ticketKind } : {}),
    ...(req.bump ? { bump: req.bump } : {}),
    ...(req.design ? { design: req.design } : {}),
    ...(req.designNotes ? { designNotes: req.designNotes } : {}),
    ...(req.criteria ? { criteria: req.criteria } : {}),
    ...(req.proofs ? { proofs: req.proofs } : {}),
    outDir,
  };
}

/** Rebuilds the request `run` used for a ticket from the durable log and the tracker's ticket. */
export function requestFromLog(log: EventLog, id: string, ticket: Ticket): VerifyRequest {
  const rv = revision(log, id);
  const plan = log.get<unknown>(revKey('plan', id, rv))?.payload;
  const base = log.get<Record<string, string>>(revKey('base', id, rv))?.payload;
  const round = rebuild(log).get(id)?.round ?? 0;
  if (!plan || !base) throw new Error(`ticket ${id} has no plan in the event log`);
  const parsed = PlanSchema.parse(plan);
  const repos = parsed.repos.map((r) => {
    // The staged candidate exists for every round; the pushed branch only after the gate passed.
    const head = (log.get<{ headSha: string }>(`stage:${r.name}:${id}:r${round}`) ?? log.get<{ headSha: string }>(`branch:${r.name}:${id}:r${round}`))?.payload.headSha;
    if (!head) throw new Error(`ticket ${id} has no pushed commit for ${r.name}`);
    return { name: r.name, baseSha: base[r.name]!, headSha: head };
  });
  type Claims = { design?: { image: string; story: string }[]; criteria?: CriterionClaim[]; proofs?: ProofClaim[] } | null | undefined;
  const claims = parsed.repos.map((r) => log.get<{ claims?: Claims }>(`patch:${r.name}:${id}:r${round}`)?.payload.claims);
  const designNotes = latestFigma(log, id, rv)?.notes ?? [];
  return {
    ...(designNotes.length > 0 ? { designNotes } : {}),
    ticket: id,
    round,
    plan: parsed,
    repos,
    pinned: base,
    ticketKind: ticket.kind,
    bump: bumpFromLabels(ticket.labels),
    design: claims.flatMap((c) => c?.design ?? []),
    criteria: { texts: parseCriteria(ticket.description), claims: claims.flatMap((c) => c?.criteria ?? []) },
    proofs: claims.flatMap((c) => c?.proofs ?? []),
  };
}
