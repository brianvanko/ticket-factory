import type { Campaign } from './model.js';

/** The repo whose `commands.rehearse` a step uses: the step's own repo, or the campaign's only repo. */
export function rehearsalRepo(c: Pick<Campaign, 'repos'>, step: { repo?: string }): string | undefined {
  return step.repo ?? (c.repos.length === 1 ? c.repos[0] : undefined);
}

export interface CampaignLint {
  /** Things that make the plan wrong or unsafe to run. `campaign approve` refuses until they are fixed (or `--force`). */
  problems: string[];
  /** Things that make a plan weaker than it should be. The owner reads them; nothing is blocked. */
  warnings: string[];
}

/** More steps than this is a warning: the playbook asks for about ten at most. */
export const SOFT_MAX_STEPS = 10;

const DONE_WHEN = /\bdone when\b\s*:/i;

/**
 * Structural checks on a campaign draft, run when it is saved and again when the owner approves it. They look only at the
 * plan's own shape. They cannot tell whether a plan is a good one, which is what the owner's read is for.
 */
export function lintCampaign(c: Campaign, opts: { rehearsable?: ReadonlySet<string> } = {}): CampaignLint {
  const problems: string[] = [];
  const warnings: string[] = [];
  const repos = new Set(c.repos);

  c.steps.forEach((step, i) => {
    const n = i + 1;
    const label = `step ${n} ("${step.title}")`;
    if (step.repo && !repos.has(step.repo)) problems.push(`${label} names repo ${step.repo}, which is not one of the campaign's repos`);
    for (const d of step.dependsOn) {
      if (d === n) problems.push(`${label} depends on itself`);
      else if (d > n) problems.push(`${label} depends on step ${d}, which comes later. Steps run in order, so a step can only depend on an earlier one`);
      else if (d > c.steps.length) problems.push(`${label} depends on step ${d}, which does not exist`);
    }
    if (step.irreversible && !step.rehearse) problems.push(`${label} is irreversible and is not rehearsed: set "rehearse": true, so the repo's own rehearsal runs on the synthetic seed before a person does it`);
    if (step.rehearse) {
      const r = rehearsalRepo(c, step);
      if (!r) problems.push(`${label} is rehearsed but the campaign has more than one repo and the step names none`);
      else if (opts.rehearsable && !opts.rehearsable.has(r)) problems.push(`${label} is rehearsed, but ${r} has no commands.rehearse in the service map`);
    }
    if (!step.irreversible && !DONE_WHEN.test(step.task)) warnings.push(`${label} has no "Done when:" sentence, so a reviewer has nothing to check it against`);
    if (step.irreversible && !/\b(check|verif|confirm)\w*/i.test(step.task)) warnings.push(`${label} is for a person but does not say how they can check it worked`);
  });

  const titles = c.steps.map((s) => s.title.trim().toLowerCase());
  for (const t of new Set(titles.filter((x, i) => titles.indexOf(x) !== i))) warnings.push(`two steps are both called "${t}"`);
  if (c.steps.length > SOFT_MAX_STEPS) warnings.push(`${c.steps.length} steps is more than about ${SOFT_MAX_STEPS}: fewer, larger steps are easier to review`);
  if (c.invariants.length === 0) warnings.push('there are no invariants, so nothing checks that the code still works between steps');
  if (c.doneChecks.length === 0) warnings.push('there are no done checks, so nothing proves the campaign finished');
  for (const check of [...c.invariants, ...c.doneChecks]) if (!repos.has(check.repo)) problems.push(`the check "${check.name}" runs in ${check.repo}, which is not one of the campaign's repos`);
  if (c.steps.every((s) => s.irreversible)) warnings.push('every step is for a person, so the factory would build nothing');
  return { problems, warnings };
}

/** The lines the owner reads under a drafted campaign. Empty when the draft is clean. */
export function renderLint(l: CampaignLint): string[] {
  return [
    ...(l.problems.length ? ['Problems to fix before approving (or approve with --force):', ...l.problems.map((p) => `- ${p}`)] : []),
    ...(l.warnings.length ? ['Warnings:', ...l.warnings.map((w) => `- ${w}`)] : []),
  ];
}
