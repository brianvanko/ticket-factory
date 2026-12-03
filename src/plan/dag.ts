import type { ServiceMap } from '../config.js';
import { LEVELS, type Plan } from './schema.js';

/**
 * Checks a plan against the service map and adds any provider-before-consumer
 * edge the planner left out. The service map, not the model, owns the edges.
 */
/**
 * The planner is an agent, so what it writes cannot lower the proof the gate asks for. The ticket's own kind is the floor:
 * a bug or feature ticket cannot be planned as a chore, and neither may be planned to target below L1 (unit tests must run).
 */
export function proofFloor(plan: Plan, ticketKind?: 'bug' | 'feature' | 'chore'): Pick<Plan, 'kind' | 'targetLevel'> {
  const kind = ticketKind === 'bug' || (ticketKind === 'feature' && plan.kind === 'chore') ? ticketKind : plan.kind;
  const target = ticketKind && ticketKind !== 'chore' && LEVELS.indexOf(plan.targetLevel) < 1 ? ('L1' as const) : plan.targetLevel;
  return { kind, targetLevel: target };
}

export function normalizePlan(plan: Plan, serviceMap: ServiceMap, ticketKind?: 'bug' | 'feature' | 'chore'): Plan {
  if (plan.campaign) {
    const known = new Set(Object.keys(serviceMap.repos));
    const inCampaign = new Set(plan.campaign.repos);
    for (const r of plan.campaign.repos) if (!known.has(r)) throw new Error(`the campaign names a repo that is not in the service map: ${r}`);
    for (const c of [...plan.campaign.invariants, ...plan.campaign.doneChecks]) if (!inCampaign.has(c.repo)) throw new Error(`the check "${c.name}" names ${c.repo}, which is not one of the campaign's repos`);
    for (const [i, st] of plan.campaign.steps.entries()) if (st.repo && !inCampaign.has(st.repo)) throw new Error(`step ${i + 1} names ${st.repo}, which is not one of the campaign's repos`);
    return plan;
  }
  const names = new Set(plan.repos.map((r) => r.name));
  if (names.size !== plan.repos.length) throw new Error('plan lists a repo more than once');
  const repos = plan.repos.map((r) => {
    const known = serviceMap.repos[r.name];
    if (!known) throw new Error(`plan names a repo that is not in the service map: ${r.name}`);
    const deps = new Set(r.dependsOn);
    for (const dep of deps) {
      if (!names.has(dep)) throw new Error(`plan: ${r.name} depends on ${dep}, which is not part of the plan`);
    }
    for (const provider of known.consumes) if (names.has(provider)) deps.add(provider);
    return { ...r, dependsOn: [...deps].sort() };
  });
  // A journey step naming a service the stack does not have can only ever fail, and would look like a reproduced bug.
  const targets = journeyTargets(serviceMap);
  for (const step of plan.repro?.steps ?? []) {
    if ('target' in step && !targets.has(step.target)) throw new Error(`the repro journey names target "${step.target}", which is not a service in the service map (known: ${[...targets].sort().join(', ')})`);
  }
  // A level with nothing to run is "not run", and the ladder cannot be climbed past it. Repos with no stack and no contract
  // cannot go beyond L1, so a higher target would only ever flag the change for something it cannot do.
  const reachable = repos.every((r) => !serviceMap.repos[r.name]!.stack && !serviceMap.repos[r.name]!.contract.provides && !serviceMap.repos[r.name]!.contract.consumes);
  const floored = proofFloor(plan, ticketKind);
  const normalized = { ...plan, repos, kind: floored.kind, targetLevel: reachable && LEVELS.indexOf(floored.targetLevel) > 1 ? ('L1' as const) : floored.targetLevel };
  waves(normalized);
  return normalized;
}

/** Service names a journey step may target: each repo's `targets` if it declares them, otherwise its `service`. */
export function journeyTargets(serviceMap: ServiceMap): Set<string> {
  return new Set(Object.values(serviceMap.repos).flatMap((r) => (r.targets.length ? r.targets : [r.service])));
}

/** Topological waves: every repo in a wave depends only on earlier waves. */
export function waves(plan: Pick<Plan, 'repos'>): string[][] {
  const remaining = new Map(plan.repos.map((r) => [r.name, new Set(r.dependsOn)]));
  const out: string[][] = [];
  while (remaining.size > 0) {
    const ready = [...remaining.entries()].filter(([, deps]) => deps.size === 0).map(([name]) => name).sort();
    if (ready.length === 0) throw new Error(`plan has a dependency cycle among: ${[...remaining.keys()].join(', ')}`);
    for (const name of ready) remaining.delete(name);
    for (const deps of remaining.values()) for (const name of ready) deps.delete(name);
    out.push(ready);
  }
  return out;
}

/** Merge order for the PR set: providers first. */
export function mergeOrder(plan: Pick<Plan, 'repos'>): string[] {
  return waves(plan).flat();
}
