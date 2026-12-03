import { mergeAcceptance } from '../overlay.js';
import { decideGate, type EvidenceManifest, type ReproResult } from '../evidence.js';
import { infraAdvice } from '../infra.js';
import { decideRequirements, hasOpenRequirements, summarise } from '../requirements.js';
import type { PlaneRun } from './context.js';

/**
 * Turns what the levels found into the evidence manifest: the reproduction grade, the requirements table, the infrastructure note and
 * the gate. It runs once, after every level, and reads the run; it changes nothing but adds the flags that follow from what was found.
 */
export function assembleManifest(run: PlaneRun, startedAt: string): EvidenceManifest {
  const { input, levels, flags, reproChecks, r1, failedOnBase, passedOnCandidate, security, visual, criteriaResult, sealed, acceptance, acceptanceFiles, acceptanceRequired, overlays, r1Tests, newTestRuns, reqFacts, recaps, browserIgnored, repos } = run;
  const { config } = run.ctx;
  const grade = failedOnBase === true ? 'R2' : r1 ? 'R1' : 'R0';
  const repro: ReproResult = {
    grade,
    failedOnBase: failedOnBase ?? (r1 ? true : null),
    passedOnCandidate: passedOnCandidate ?? (grade === 'R1' ? true : null),
    checks: reproChecks,
    detail:
      grade === 'R2'
        ? `the repro journey fails on the base commits${passedOnCandidate === true ? ' and passes on the candidates' : passedOnCandidate === false ? ' and STILL FAILS on the candidates' : ''}`
        : grade === 'R1'
          ? 'tests changed by this patch fail on the base commit and pass on the candidate; no failing journey on the running stack'
          : !input.plan.repro
            ? 'the plan has no repro journey and no changed test fails on base'
            : failedOnBase === false
              ? 'the repro journey passes on the base commits, so it does not show the bug'
              : 'the repro could not be run',
  };

  // The journey cases and the overlay tests are one acceptance result. With neither, what stays is the "none exist" marker a feature needs.
  const finalAcceptance = mergeAcceptance(acceptanceFiles.length ? acceptance : undefined, overlays) ?? acceptance;

  // What the ticket asked for, and what shows each ask done. Decided here from the plane's own runs; the coder's claims only say where to look.
  const requirements = decideRequirements(input.plan.requirements ?? [], input.proofs ?? [], {
    planKind: input.plan.kind,
    changed: reqFacts?.changed ?? [],
    changedTests: reqFacts?.changedTests ?? [],
    unitsPassed: reqFacts?.unitsPassed ?? false,
    ...(reqFacts?.patch ? { patch: reqFacts.patch } : {}),
    r1Tests,
    newTests: newTestRuns,
    ...(input.plan.repro ? { reproJourney: { name: input.plan.repro.name, shown: grade === 'R2' && passedOnCandidate === true } } : {}),
    ...(finalAcceptance ? { acceptance: finalAcceptance } : {}),
  });
  // A constraint the patch breaks is always raised, whatever the owner's switch says: it is a fact read from git, not a missing proof.
  for (const row of requirements.rows) {
    if (row.status !== 'violated') continue;
    flags.push({ kind: 'constraint-violated', ...(row.files?.[0] ? { file: row.files[0] } : {}), detail: `${row.id} ("${row.text.slice(0, 100)}"): ${row.reason ?? 'the patch breaks it'}` });
  }
  if (config.verification.requireRequirementsShown && hasOpenRequirements(requirements)) {
    const open = requirements.listed ? summarise(requirements).open.join(', ') : '';
    flags.push({ kind: 'requirements-not-shown', detail: requirements.listed ? `not shown by the plane: ${open}` : "the plan listed no requirements, so the ticket's asks are not mapped to any proof" });
  }

  // A Docker or registry fault is said once, plainly, in the flags: the gate is then flagged, never failed, and the text says what to do.
  for (const l of levels) for (const c of l.checks) if (c.infra) run.infra.record(c.infra);
  if (run.infra.size > 0) flags.push({ kind: 'infrastructure-fault', detail: infraAdvice(input.ticket, run.infra.seen) });

  // A design the ticket linked (a Figma file) that could not be read: the work went ahead without that reference, and the pull request says so.
  for (const note of input.designNotes ?? []) flags.push({ kind: 'design-reference-unreadable', detail: note });

  return {
    schema: 1,
    ticket: input.ticket,
    round: input.round,
    // Only what was materialised and checked, taken from what the run resolved, never copied from the request.
    repos: Object.values(repos).filter((r) => r.changed).map((r) => ({ name: r.name, baseSha: r.baseSha, headSha: r.headSha })),
    target: input.plan.targetLevel,
    repro,
    levels,
    sealed,
    ...(finalAcceptance ? { acceptance: finalAcceptance } : {}),
    ...(visual ? { visual } : {}),
    ...(criteriaResult ? { criteria: criteriaResult } : {}),
    requirements,
    ...(browserIgnored > 0 ? { browser: { expectedIgnored: browserIgnored } } : {}),
    ...(security ? { security } : {}),
    ...(recaps.length ? { recap: recaps } : {}),
    flags,
    ...decideGate({ plan: input.plan, levels, repro, sealed, acceptance: finalAcceptance, acceptanceRequired, visual, criteria: criteriaResult, security, bump: input.bump, flags }),
    startedAt,
    finishedAt: new Date().toISOString(),
  };
}
