import type { Constraint, ProofClaim, Requirement } from '../plan/requirements.js';
import { DEFAULT_DEPENDENCY_PATHS } from '../sandbox/dependency-files.js';
import { matchesAny } from '../util/glob.js';
import { redactEmails } from '../util/pii.js';
import type { SealedResult } from './evidence.js';
import type { NewTestRun } from './test-run.js';

/**
 * How well the plane can show that a requirement of the ticket is met. Decided from what the plane ran, never from an agent's word.
 * - shown: a test the patch added or changed failed on the base and passes on the candidate, or a journey or a person's acceptance
 *   cases ran in the plane and passed.
 * - change-made: the named file was changed (and, for a test, the unit tests pass). The weakest kind: it says the work was touched, not that it holds.
 * - claimed-only: the coder says something proves it and the plane could not confirm it. `reason` says why.
 * - not-shown: nothing maps to it.
 * - proven-by-plane: a constraint on the patch (no CI file touched, no dependency change, no email added, only these paths) that the
 *   plane read from the verified commits and found to hold. Never decided from a tag or a claim.
 * - violated: the same kind of constraint, and the patch breaks it. `files` names what broke it; the gate is flagged.
 */
export type RequirementStatus = 'shown' | 'proven-by-plane' | 'change-made' | 'claimed-only' | 'not-shown' | 'violated';

export interface RequirementRow {
  id: string;
  text: string;
  source: string;
  status: RequirementStatus;
  /** What the status rests on, in one line: the test, the journey, the case count. Empty for not-shown. */
  proof: string;
  /** Why a claim was not confirmed. */
  reason?: string;
  /** For a violated constraint: the files that broke it (paths only, at most 10). */
  files?: string[];
}

export interface RequirementsResult {
  /** False when the plan listed no requirements: the ticket's asks are not mapped to anything. */
  listed: boolean;
  rows: RequirementRow[];
}

/** What the plane knows after its own runs. */
export interface RequirementFacts {
  planKind: 'bug' | 'feature' | 'chore';
  /** Every file the patch changed (not deleted), by repo. */
  changed: { repo: string; path: string }[];
  /** Of those, the ones that match the repo's test globs. */
  changedTests: { repo: string; path: string }[];
  /** Changed test files from a repo whose set failed on the base commit and passed on the candidate (the R1 pair of checks). */
  r1Tests: { repo: string; path: string }[];
  /**
   * What the plane learned about each changed test file from the runner's own output (check T1): was it run, and for a feature or chore
   * did it fail on the base commit. Absent for a manifest from before this existed. File level: a file with one new test and one old one counts once.
   */
  newTests?: NewTestRun[];
  /** Whether the repo-level unit tests (L1) passed on the candidate. */
  unitsPassed: boolean;
  /** The plan's reproduction journey, if any, and whether it failed on the base and passed on the candidate (grade R2). */
  reproJourney?: { name: string; shown: boolean };
  acceptance?: SealedResult;
  /**
   * What the patch did, for requirements tagged with a constraint: every path it touched, deleted ones included, and the paths whose
   * added lines contain an email address. Absent when the plane could not read the patch; a constraint is then not shown.
   */
  patch?: { touched: { repo: string; path: string }[]; emailAdds: { repo: string; path: string }[] };
}

const norm = (p: string): string => p.trim().replace(/^\.\//, '').replace(/\\/g, '/');
/** The file part of `path::test name`. */
export const proofPath = (where: string): string => norm(where.split('::')[0] ?? '');
type Hit = { repo: string; path: string };

/**
 * The one changed file in one repo that a claim names. The claim is a path the coder wrote, and it may be the full path in the repo, the
 * path with the repo's name in front, or the path with leading folders left off. Each form is tried in that order and the first that
 * fits anything decides: a single file is the answer, and several files (the same path in two repos, a bare name that two folders
 * share) are "many", never a guess. A suffix is taken only on a `/` boundary.
 */
function resolveFile(list: Hit[], claimed: string): { one: Hit } | { many: Hit[] } | null {
  if (claimed === '') return null;
  const forms: ((h: Hit) => boolean)[] = [
    (h) => h.path === claimed,
    (h) => claimed === `${h.repo}/${h.path}`,
    (h) => h.path.endsWith(`/${claimed}`),
    (h) => claimed.endsWith(`/${h.path}`),
  ];
  for (const fits of forms) {
    const hits = list.filter(fits);
    if (hits.length === 1) return { one: hits[0]! };
    if (hits.length > 1) return { many: hits };
  }
  return null;
}
const manyReason = (p: string, hits: Hit[]): string => `${p} fits more than one changed file (${list2(hits)}); name the full path`;
const list2 = (hits: Hit[]): string => hits.slice(0, 3).map((h) => `${h.repo}/${h.path}`).join(', ') + (hits.length > 3 ? ` and ${hits.length - 3} more` : '');
const sameFile = (a: Hit, b: Hit): boolean => a.repo === b.repo && a.path === b.path;

const RANK: Record<RequirementStatus, number> = { shown: 3, 'proven-by-plane': 3, violated: 3, 'change-made': 2, 'claimed-only': 1, 'not-shown': 0 };

function judge(c: ProofClaim, f: RequirementFacts): { status: RequirementStatus; proof: string; reason?: string } {
  const where = redactEmails(c.where).slice(0, 200);
  if (c.kind === 'diff') {
    const p = proofPath(c.where);
    const hit = resolveFile(f.changed, p);
    if (hit && 'many' in hit) return { status: 'claimed-only', proof: where, reason: manyReason(p, hit.many) };
    return hit ? { status: 'change-made', proof: `${p} was changed` } : { status: 'claimed-only', proof: where, reason: `${p || 'the named file'} was not changed by this patch` };
  }
  if (c.kind === 'test') {
    const p = proofPath(c.where);
    const found = resolveFile(f.changed, p);
    if (!found) return { status: 'claimed-only', proof: where, reason: `${p || 'the named file'} was not added or changed by this patch` };
    if ('many' in found) return { status: 'claimed-only', proof: where, reason: manyReason(p, found.many) };
    const file = found.one;
    if (!f.changedTests.some((t) => sameFile(t, file))) return { status: 'claimed-only', proof: where, reason: `${p} is not a test file for its repo` };
    const run = f.newTests?.find((t) => sameFile(t, file));
    if (run && run.collected === false) return { status: 'claimed-only', proof: where, reason: `the repo's test runner did not run ${p} (its include pattern may not match this file name), so the tests in it prove nothing` };
    const r1 = f.r1Tests.find((t) => sameFile(t, file));
    // The R1 pair of checks runs a repo's changed test files together, so it says the set failed on the base, not that this file did. When
    // the plane also ran this file alone on the base, that result decides: a file that passes without the change shows nothing new.
    if (r1 && run?.base === 'passes') return { status: 'change-made', proof: `${where}: added or changed, and the unit tests pass`, reason: 'it also passes without the change, so it does not show the new behaviour' };
    if (r1) return { status: 'shown', proof: `${where}: failed on the base commit, passes on the candidate (checks R1:${r1.repo}:new-tests-fail-on-base and new-tests-pass-on-candidate)` };
    if (f.planKind === 'bug') return { status: 'claimed-only', proof: where, reason: 'the changed tests were not shown to fail on the base commit (reproduction grade R0)' };
    if (f.unitsPassed && run) {
      if (run.base === 'fails' && run.passesOnCandidate === true) return { status: 'shown', proof: `${where}: fails on the base commit, passes on the candidate (checks T1:${run.repo}:new-tests-fail-on-base and new-tests-run-on-candidate; whole file, not each test)` };
      if (run.base === 'passes') return { status: 'change-made', proof: `${where}: added or changed, and the unit tests pass`, reason: 'it also passes without the change, so it does not show the new behaviour' };
      if (run.base === 'could-not-run') return { status: 'change-made', proof: `${where}: added or changed, and the unit tests pass`, reason: 'it could not be run on the base commit, so it is not shown to fail before the change' };
    }
    return f.unitsPassed
      ? { status: 'change-made', proof: `${where}: added or changed, and the unit tests pass; not shown to fail before the change` }
      : { status: 'claimed-only', proof: where, reason: 'the unit tests did not pass' };
  }
  if (c.kind === 'journey') {
    const j = f.reproJourney;
    const named = j !== undefined && j.name === c.where.trim();
    if (j && j.shown && named) return { status: 'shown', proof: `journey "${j.name}": failed on the base commits, passes on the candidates` };
    return { status: 'claimed-only', proof: where, reason: named ? 'the journey was not shown to fail on the base and pass on the candidate' : 'the plane ran no reproduction journey by that name' };
  }
  const a = f.acceptance;
  if (a && !a.notApplicable && a.total > 0 && a.status === 'passed') return { status: 'shown', proof: `${a.passed} of ${a.total} acceptance cases written by the owner passed` };
  return { status: 'claimed-only', proof: where, reason: a && a.total > 0 ? "the owner's acceptance cases did not all pass" : 'no acceptance cases written by the owner ran' };
}

const list = (paths: string[]): string => paths.slice(0, 3).join(', ') + (paths.length > 3 ? ` and ${paths.length - 3} more` : '');

type Judged = { status: RequirementStatus; proof: string; reason?: string; files?: string[] };

/** Decides one constraint from the patch alone. `undefined` means the plane could not read the patch. */
function judgeConstraint(c: Constraint, patch: RequirementFacts['patch']): Judged | undefined {
  if (!patch) return undefined;
  const paths = patch.touched.map((f) => f.path);
  const broke = (files: string[], what: string): Judged => ({ status: 'violated', proof: '', reason: `${what}: ${list(files)}`, files: files.slice(0, 10) });
  if (c.kind === 'no-change') {
    const hit = paths.filter((p) => matchesAny(p, c.paths));
    return hit.length ? broke(hit, `the patch changes files it must not touch (${c.paths.join(', ')})`) : { status: 'proven-by-plane', proof: `none of the ${paths.length} changed file(s) match ${c.paths.join(', ')}` };
  }
  if (c.kind === 'only-change') {
    const out = paths.filter((p) => !matchesAny(p, c.paths));
    return out.length ? broke(out, `the patch changes files outside ${c.paths.join(', ')}`) : { status: 'proven-by-plane', proof: `all ${paths.length} changed file(s) are within ${c.paths.join(', ')}` };
  }
  if (c.kind === 'no-dependency-change') {
    const hit = paths.filter((p) => matchesAny(p, DEFAULT_DEPENDENCY_PATHS));
    return hit.length ? broke(hit, 'the patch changes dependency files') : { status: 'proven-by-plane', proof: `no dependency manifest or lock file is among the ${paths.length} changed file(s)` };
  }
  const hit = [...new Set(patch.emailAdds.map((f) => f.path))];
  return hit.length ? broke(hit, 'an added line contains an email address') : { status: 'proven-by-plane', proof: `no added line in the ${paths.length} changed file(s) contains an email address` };
}

/**
 * Maps each requirement of the ticket to the best proof the plane can confirm. A requirement with several claims takes the strongest
 * one that held. Nothing here reads a claim as true: a claim that points at a file the patch did not touch is "claimed only".
 */
export function decideRequirements(requirements: Requirement[], proofs: ProofClaim[], facts: RequirementFacts): RequirementsResult {
  if (requirements.length === 0) return { listed: false, rows: [] };
  const rows: RequirementRow[] = requirements.map((r) => {
    const mine = proofs.filter((p) => p.requirement === r.id);
    const base = { id: r.id, text: redactEmails(r.text), source: redactEmails(r.source) };
    // A constraint is decided from the patch whatever the coder claimed; a violation cannot be outvoted by a claim.
    if (r.constraint) {
      const j = judgeConstraint(r.constraint, facts.patch);
      return j ? { ...base, ...j } : { ...base, status: 'not-shown' as const, proof: '', reason: 'the plane could not read the patch to check it' };
    }
    if (mine.length === 0) return { ...base, status: 'not-shown' as const, proof: '', reason: 'nothing maps to it' };
    let best = judge(mine[0]!, facts);
    for (const c of mine.slice(1)) {
      const j = judge(c, facts);
      if (RANK[j.status] > RANK[best.status]) best = j;
    }
    return { ...base, ...best };
  });
  return { listed: true, rows };
}

/** The plane's own count: how many requirements are shown, how many only had a change made, and which are neither. */
export function summarise(result: RequirementsResult): { total: number; shown: number; changeMade: number; open: string[] } {
  const open = result.rows.filter((r) => r.status === 'claimed-only' || r.status === 'not-shown' || r.status === 'violated').map((r) => r.id);
  return { total: result.rows.length, shown: result.rows.filter((r) => r.status === 'shown' || r.status === 'proven-by-plane').length, changeMade: result.rows.filter((r) => r.status === 'change-made').length, open };
}

/** True when the ticket's asks are not all shown or at least touched: an unlisted plan counts as not shown. */
export function hasOpenRequirements(result: RequirementsResult | undefined): boolean {
  if (!result || !result.listed) return true;
  return summarise(result).open.length > 0;
}
