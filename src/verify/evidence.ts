import type { SecurityResult } from '../security/bump.js';
import { z } from 'zod';
import { CriterionClaimSchema, type CoverageResult } from '../design/coverage.js';
import { dataRequests } from '../plan/data-request.js';
import { ProofClaimSchema } from '../plan/requirements.js';
import type { RequirementsResult } from './requirements.js';
import type { Level, Plan } from '../plan/schema.js';
import { levelIndex, reachedLevel, type LevelStatus, type ReproGrade } from './ladder.js';
import type { Recap } from '../primitives/recap.js';

/** One command the verification plane ran itself. Only these count as proof. */
export interface Check {
  id: string;
  repo?: string;
  command: string;
  exitCode: number;
  passed: boolean;
  durationMs: number;
  logFile?: string;
  note?: string;
  /** Failed on the candidate, and the same command also fails on the base commits. */
  baselineRed?: boolean;
  /** Set when the check could not run because Docker or the registry misbehaved, so it says nothing about the change. Why, in plain words. */
  infra?: string;
}

export interface LevelResult {
  level: Level;
  status: LevelStatus;
  checks: Check[];
  note?: string;
}

export interface Flag {
  kind: string;
  repo?: string;
  file?: string;
  detail: string;
}

/**
 * Sealed results carry counts and case numbers only, so the cases cannot leak
 * back to an agent through a report.
 */
export interface SealedResult {
  status: 'passed' | 'failed' | 'did_not_run';
  total: number;
  passed: number;
  failedCases: number[];
  reason?: string;
  /** True when no repo in the workspace has a stack, so there is nothing for sealed cases to run against. Not a warning. */
  notApplicable?: boolean;
}

export interface ReproResult {
  grade: ReproGrade;
  /** True when the repro failed on the base commits, which is what a real repro does. */
  failedOnBase: boolean | null;
  passedOnCandidate: boolean | null;
  detail: string;
  /** The runs behind the grade. */
  checks?: Check[];
}

export type Gate = 'pass' | 'flagged' | 'fail';

export interface EvidenceManifest {
  schema: 1;
  ticket: string;
  round: number;
  /** Evidence is valid for exactly these commits and no others. */
  repos: { name: string; baseSha: string; headSha: string }[];
  target: Level;
  reached: Level | 'none';
  repro: ReproResult;
  levels: LevelResult[];
  sealed: SealedResult;
  /**
   * Acceptance cases a person wrote for this ticket (`<workspace>/acceptance/<ticket>/`), hidden from agents like sealed
   * cases. Absent for a ticket that needs none.
   */
  acceptance?: SealedResult;
  /** A UI change compared with the owner's reference images. */
  visual?: VisualResult;
  /** Whether each of the ticket's acceptance criteria is mapped to a test or story that exists in the candidate. */
  criteria?: CoverageResult;
  /** What the ticket asked for, and for each ask what the plane could confirm shows it done. Decided by the plane from its own runs. */
  requirements?: RequirementsResult;
  /** Browser errors that matched the profile's `knownBrowserNoise` and so did not flag. Shown as "expected, ignored: N". */
  browser?: { expectedIgnored: number };
  /** Present for a dependency-bump ticket: known vulnerabilities before and after, by the same scanner. */
  security?: SecurityResult;
  /** For each changed repo that has a primitive map: which primitives the change touches and how far. Computed, not claimed. */
  recap?: Recap[];
  flags: Flag[];
  gate: Gate;
  reasons: string[];
  note: { doneMeans: string; shownBy: string[]; notProvenYet: string[] };
  startedAt: string;
  finishedAt: string;
}

/** What an agent says about its own work. Recorded, shown, never trusted. */
/** One reference image and the story that is meant to match it. Rendered and compared by the plane. */
export interface VisualCase {
  image: string;
  story: string;
  status: 'pass' | 'flag' | 'fail' | 'error';
  /** Share of pixels that differ, 0 to 1. Absent when nothing was rendered. */
  ratio?: number;
  detail: string;
  /** Files in the run's visual folder, for a person to look at. */
  files?: { reference: string; actual: string; diff: string };
}
export interface VisualResult {
  status: 'passed' | 'flagged' | 'failed' | 'did_not_run';
  cases: VisualCase[];
  passBelow: number;
  failAbove: number;
  reason?: string;
}

export const AgentNoteSchema = z.object({
  /** For a UI change: which story matches which reference image. The plane renders that story and compares it. */
  /** Which test or story shows each numbered acceptance criterion. Checked by the plane against the candidate. */
  criteria: z.array(CriterionClaimSchema).max(40).default([]),
  design: z.array(z.object({ image: z.string().max(200), story: z.string().max(300) })).max(20).default([]),
  /** For each requirement of the ticket (R-1...): the test, journey, case or file the coder says shows it. Claims; the plane decides. */
  // A malformed entry is dropped, not an error: the requirement it named then has no proof and is shown as not shown.
  proofs: z
    .array(z.unknown())
    .max(100)
    .default([])
    .transform((list) => list.flatMap((x) => { const r = ProofClaimSchema.safeParse(x); return r.success ? [r.data] : []; })),
  /** Steps a reviewer can follow by hand to see the change working, each an action plus what to expect. Screened before they are shown. */
  verifySteps: z.array(z.string().max(1000)).max(20).optional(),
  doneMeans: z.string().default(''),
  shownBy: z.array(z.object({ command: z.string(), exitCode: z.number() })).default([]),
  notProvenYet: z.array(z.string()).default([]),
  /** Outside data the coder asks the engine to look at (at most 3). A request is never evidence; the engine decides. */
  dataRequests: dataRequests(3),
});
export type AgentNote = z.infer<typeof AgentNoteSchema>;

export const ReviewSchema = z.object({
  verdict: z.enum(['approve', 'request_changes']),
  /** Check ids from the evidence manifest that the verdict rests on. */
  reliedOn: z.array(z.string()),
  comments: z.array(z.string()).default([]),
  /**
   * Requested changes the coder can make without a decision from the owner: a missing test, an unhandled case, a weakened
   * assertion. Each says what to change and where. Anything that needs product judgement, or a trade between two rules,
   * stays in `comments` for the owner. Only a valid `request_changes` review can send these back for another round.
   */
  fixable: z.array(z.string()).default([]),
  /** Things outside this change that the owner should know: the same problem elsewhere, a risk it leaves. One plain sentence each. */
  followUps: z.array(z.string()).default([]),
  /** For each requirement id of the ticket: does the change meet it. A model's opinion, shown as one, never as proof. */
  requirements: z.array(z.object({ id: z.string().max(10), verdict: z.enum(['met', 'not_met', 'cannot_tell']), looked: z.string().max(300).default('') })).max(30).optional(),
});
export type Review = z.infer<typeof ReviewSchema>;

export interface GateInput {
  plan: Pick<Plan, 'kind' | 'targetLevel' | 'doneMeans' | 'repro'>;
  levels: LevelResult[];
  repro: ReproResult;
  sealed: SealedResult;
  acceptance?: SealedResult;
  visual?: VisualResult;
  /** Whether each of the ticket's acceptance criteria is mapped to a test or story that exists in the candidate. */
  criteria?: CoverageResult;
  /** True for a feature ticket: its gate cannot pass without person-written acceptance cases that ran and passed. */
  acceptanceRequired?: boolean;
  security?: SecurityResult;
  /** Set for a dependency-bump ticket. `advisories` are the ids the ticket asks to fix (may be empty). */
  bump?: { advisories: string[] };
  flags: Flag[];
}

/**
 * Decides the gate from machine-run results only.
 * fail: something was run and failed. No PR is opened.
 * flagged: nothing failed, but the proof is incomplete or suspicious. Draft PR with warnings.
 * pass: target level reached, bug reproduced, sealed cases ran and passed, no flags.
 */
export function decideGate(input: GateInput): Pick<EvidenceManifest, 'reached' | 'gate' | 'reasons' | 'note'> {
  const { plan, levels, repro, sealed, flags, acceptance, acceptanceRequired, security, bump, visual, criteria } = input;
  const reached = reachedLevel(levels);
  const failures: string[] = [];
  const warnings: string[] = [];

  for (const l of levels) {
    if (l.status === 'failed') {
      const bad = l.checks.filter((c) => !c.passed);
      const own = bad.filter((c) => !c.baselineRed).map((c) => c.id);
      const inherited = bad.filter((c) => c.baselineRed).map((c) => c.id);
      if (own.length > 0 || inherited.length === 0) failures.push(`${l.level} failed: ${own.join(', ') || l.note || 'see logs'}`);
      // Tests must pass before a change can merge. A level that is red on the base commit too is still red: it fails
      // the gate. The reason says it was already red, so the coder and reviewer know it is not their change, and a
      // cleanup ticket (not this one) is what makes the base green.
      if (inherited.length > 0) {
        const byName = bad.filter((c) => c.baselineRed).every((c) => c.note?.includes('every failing test also fails'));
        const inheritedNote = byName ? 'no new failing test' : 'failing tests could not be compared by name';
        failures.push(`${l.level} is red (${inherited.join(', ')}) and was already red on the base commits (${inheritedNote}); it must be green before this can merge`);
      }
    }
  }
  if (repro.passedOnCandidate === false) failures.push('the reproduction still fails on the candidate commits');
  if (sealed.status === 'failed') failures.push(`sealed cases failed: ${sealed.failedCases.map((n) => `#${n}`).join(', ')}`);

  // A dependency bump is judged by what the vulnerability scanner says about the base and the candidate, run by the plane.
  if (bump) {
    const scans = security?.repos ?? [];
    if (scans.length === 0) warnings.push('no vulnerability scan ran for this dependency bump, so nothing shows it fixes anything');
    // An advisory goes by several ids (GHSA, CVE, PYSEC), and a ticket may name any of them. With several repos scanned, each is asked to
    // fix only what it had before; an advisory that none of them had is a failure of its own.
    const goesBy = (a: { id: string; aliases?: string[] }, id: string): boolean => a.id === id || (a.aliases ?? []).includes(id);
    const hadBefore = (r: (typeof scans)[number], id: string): boolean => r.before.some((a) => goesBy(a, id));
    if (scans.length > 1) {
      const nowhere = bump.advisories.filter((id) => !scans.some((r) => hadBefore(r, id)));
      if (nowhere.length > 0) failures.push(`the bump names ${nowhere.join(', ')}, which none of the scanned repos had before the change`);
    }
    for (const r of scans) {
      if (r.unsupported || !r.diff) {
        warnings.push(`${r.repo}: could not scan for vulnerabilities (${r.unsupported ?? 'no result'})`);
        continue;
      }
      // Some parts of the repo were scanned and others could not be: what was scanned is judged below, and the rest is never passed.
      if (r.notScanned && r.notScanned.length > 0) warnings.push(`${r.repo}: part of the repo could not be scanned for vulnerabilities (${r.notScanned.join('; ')}), so the bump is not shown safe there`);
      if (r.diff.introduced.length > 0) failures.push(`${r.repo}: the bump introduces known vulnerabilities: ${r.diff.introduced.slice(0, 5).map((a) => `${a.id} in ${a.package}`).join(', ')}`);
      const fixed = r.diff.fixed;
      const required = scans.length > 1 ? bump.advisories.filter((id) => hadBefore(r, id)) : bump.advisories;
      const missing = required.filter((id) => !fixed.some((a) => goesBy(a, id)));
      if (bump.advisories.length > 0 && missing.length > 0) failures.push(`${r.repo}: the bump does not fix ${missing.join(', ')}`);
      else if (bump.advisories.length === 0 && r.diff.fixed.length === 0) failures.push(`${r.repo}: the bump fixes no known vulnerability (${r.before.length} before, ${r.after.length} after)`);
      // What is left in the repo is a note when the ticket named the advisories it targeted and the plane saw every one fixed and none
      // introduced: the leftovers are other work (the PR says how many). With no named advisory, or a target that did not get fixed,
      // the leftovers keep flagging, because nothing then shows the bump did what it was for.
      const targetedAllFixed = bump.advisories.length > 0 && missing.length === 0 && r.diff.introduced.length === 0 && !(r.notScanned && r.notScanned.length > 0);
      if (r.diff.remaining.length > 0 && !targetedAllFixed) warnings.push(`${r.repo}: ${r.diff.remaining.length} known vulnerabilit${r.diff.remaining.length === 1 ? 'y' : 'ies'} remain: ${r.diff.remaining.slice(0, 5).map((a) => `${a.id} in ${a.package}`).join(', ')}`);
    }
  }
  // A feature has no failing test to reproduce, so what proves it is cases a person wrote before the work started.
  // Without them the agent's own tests are all there is, and that proves nothing about what was asked.
  if (visual?.status === 'failed') failures.push(`the result does not match the design: ${visual.cases.filter((c) => c.status === 'fail' || c.status === 'error').map((c) => `${c.image} (${c.detail})`).join('; ')}`);
  else if (visual?.status === 'flagged') warnings.push(`the result is close to the design but not within tolerance: ${visual.cases.filter((c) => c.status === 'flag').map((c) => `${c.image} (${c.detail})`).join('; ')}; a person must look`);
  else if (visual?.status === 'did_not_run') warnings.push(`the design comparison did NOT run${visual.reason ? ` (${visual.reason})` : ''}`);
  if (criteria?.status === 'failed') failures.push(`acceptance criteria with no test or story that shows them: ${criteria.rows.filter((r) => r.how === 'none').map((r) => `#${r.n} (${r.detail})`).join('; ')}`);
  else if (criteria?.status === 'flagged') warnings.push(`acceptance criteria the coder says cannot be tested: ${criteria.rows.filter((r) => r.how === 'waived').map((r) => `#${r.n} (${r.detail})`).join('; ')}; a person must check them`);
  if (acceptance?.status === 'failed') failures.push(`acceptance cases failed: ${acceptance.failedCases.map((n) => `#${n}`).join(', ')}`);
  else if (acceptance?.status === 'did_not_run' && acceptance.total > 0) warnings.push(`acceptance cases did NOT run${acceptance.reason ? ` (${acceptance.reason})` : ''}`);
  else if (acceptanceRequired && (!acceptance || acceptance.total === 0) && !(visual && visual.cases.length > 0 && visual.status !== 'did_not_run')) warnings.push('a feature has no person-written acceptance cases (add them under acceptance/<ticket>/ in the workspace); nothing shows it does what was asked');
  if (sealed.status === 'did_not_run' && !sealed.notApplicable) warnings.push(`sealed cases did NOT run${sealed.reason ? ` (${sealed.reason})` : ''}`);
  if (plan.kind === 'bug' && repro.grade === 'R0') warnings.push(`bug not reproduced (R0): ${repro.detail}`);
  // A repro journey that was never seen failing on base proves nothing about the stack, whatever the unit tests say.
  if (plan.repro && repro.grade === 'R1') warnings.push(`the plan's repro journey was not shown to fail on the base commits; reproduction rests on unit tests only (R1)`);
  // Failing on base is half the proof. A repro journey with no result on the candidates (it could not run, or the
  // runner returned nothing) shows nothing about the fix, and must never pass the gate by default.
  if (plan.repro && repro.grade === 'R2' && repro.passedOnCandidate === null) {
    warnings.push(`the plan's repro journey fails on the base commits but produced no result on the candidate commits, so the fix is not shown to work`);
  }
  if (levelIndex(reached) < levelIndex(plan.targetLevel)) {
    warnings.push(`evidence reached ${reached}; the plan's target is ${plan.targetLevel}`);
  }
  for (const f of flags) warnings.push(`${f.kind}${f.file ? ` in ${f.repo}/${f.file}` : ''}: ${f.detail}`);

  const gate: Gate = failures.length > 0 ? 'fail' : warnings.length > 0 ? 'flagged' : 'pass';
  const passedChecks = levels.flatMap((l) => (l.status === 'passed' ? l.checks.filter((c) => c.passed).map((c) => c.id) : []));
  return {
    reached,
    gate,
    reasons: [...failures, ...warnings],
    note: { doneMeans: plan.doneMeans, shownBy: passedChecks, notProvenYet: warnings },
  };
}

/** Ids of checks a reviewer is allowed to cite: ones that ran and passed. */
export function citableChecks(evidence: EvidenceManifest): Set<string> {
  // The reproduction checks (R1: new tests fail on base and pass on the candidate; R2: the journey on the running stack) are
  // evidence too, and are what a reviewer should lean on for a bug fix. They live under `repro`, not under a level.
  const fromLevels = evidence.levels.flatMap((l) => l.checks.filter((c) => c.passed).map((c) => c.id));
  const fromRepro = (evidence.repro.checks ?? []).filter((c) => c.passed).map((c) => c.id);
  return new Set([...fromLevels, ...fromRepro]);
}

/** What a coder is told after a failed round. Sealed details are deliberately left out. */
export function feedbackFor(evidence: EvidenceManifest): string {
  const lines = [`Verification of your previous attempt reached ${evidence.reached} (target ${evidence.target}).`];
  for (const l of evidence.levels) {
    // A check that could not run because Docker misbehaved is not the coder's to fix, and telling them so would make them change good code.
    for (const c of l.checks.filter((c) => !c.passed && !c.infra)) {
      // A check that is red on the base commit too is not the coder's doing and cannot be fixed by this change.
      // Only a comparison by test name can say the failures are the base's own. By exit code or by file name, a new failure of the
      // change can hide inside the old one, so the coder is not told to leave it alone.
      if (c.baselineRed && c.note?.includes('could not be compared')) lines.push(`- ${l.level} check ${c.id} also fails on the base commit, but the failures could not be compared test by test, so some of them may be yours. Run it and make sure your change did not add a new failure.`);
      else if (c.baselineRed) lines.push(`- ${l.level} check ${c.id} is red on the base commit too, so it is not caused by your change. Do not try to fix it; just do not add new failures.`);
      else lines.push(`- ${l.level} check failed: ${c.id} (\`${c.command}\`, exit ${c.exitCode})${c.note ? `: ${c.note}` : ''}`);
    }
  }
  if (evidence.repro.passedOnCandidate === false) lines.push(`- The reproduction still fails: ${evidence.repro.detail}`);
  if (evidence.sealed.status === 'failed') lines.push(`- ${evidence.sealed.failedCases.length} sealed acceptance case(s) failed. Their content is not available to you.`);
  if (evidence.acceptance?.status === 'failed') lines.push(`- ${evidence.acceptance.failedCases.length} of the owner's acceptance case(s) for this ticket failed. Their content is not available to you; re-read the ticket.`);
  for (const r of evidence.criteria?.rows ?? []) if (r.how === 'none') lines.push(`- Acceptance criterion #${r.n} ("${r.text}") has no test or story that shows it: ${r.detail}. Name one in the "criteria" list of out/evidence.json.`);
  for (const c of evidence.visual?.cases ?? []) if (c.status !== 'pass') lines.push(`- Design: ${c.image} vs story ${c.story || '(none named)'}: ${c.detail}. ${c.files ? 'The reference, your render and a diff are in /workspace/design/ (files starting "visual-").' : ''}`);
  if (evidence.visual?.status === 'did_not_run') lines.push(`- The design comparison did not run: ${evidence.visual.reason ?? 'unknown'}.`);
  for (const f of evidence.flags) if (f.kind !== 'infrastructure-fault') lines.push(`- Flag: ${f.kind}${f.file ? ` (${f.file})` : ''}: ${f.detail}`);
  return lines.join('\n');
}
