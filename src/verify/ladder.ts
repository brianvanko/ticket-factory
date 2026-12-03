import { LEVELS, type Level } from '../plan/schema.js';

export const LEVEL_MEANING: Record<Level | 'L5', { meaning: string; where: string }> = {
  L0: { meaning: 'Static: types, lint, build', where: 'verification plane (also sandbox)' },
  L1: { meaning: 'Unit tests of each changed repo', where: 'verification plane (also sandbox)' },
  L2: { meaning: 'Contract: consumer expectations match provider', where: 'verification plane' },
  L3: { meaning: 'Partial integration: changed services real, others mocked', where: 'verification plane' },
  L4: { meaning: 'Full stack: all affected services real, synthetic data', where: 'verification plane' },
  L5: { meaning: 'Deployed environment (staging)', where: 'human-triggered, out of scope' },
};

/** Reproduction is graded separately from the evidence level. */
export type ReproGrade = 'R0' | 'R1' | 'R2';
export const REPRO_MEANING: Record<ReproGrade, string> = {
  R0: 'not reproduced',
  R1: 'failing automated test on the base commit',
  R2: 'failing journey on the running stack at the base commits',
};

/**
 * What onboarding writes for a check the repo does not have (no lint or typecheck script, no tests). It is not a command. A
 * stand-in such as `true` exits 0, so a level would "pass" having checked nothing; this makes the level `not_run` instead.
 */
export const NOT_CONFIGURED = 'factory:not-configured';
export const isConfigured = (command: string): boolean => command.trim() !== NOT_CONFIGURED;

/**
 * `not_applicable` is for a level that has nothing to check by the shape of the change (no contract between the changed repos).
 * It never stands in for a check that was missing or broken: that stays `not_run`, which stops the reached level.
 */
export type LevelStatus = 'passed' | 'failed' | 'not_run' | 'not_applicable';

/** The highest level such that it and every level below it passed. A level that does not apply is skipped, not counted as a gap. */
export function reachedLevel(levels: { level: Level; status: LevelStatus }[]): Level | 'none' {
  let reached: Level | 'none' = 'none';
  for (const level of LEVELS) {
    const status = levels.find((l) => l.level === level)?.status;
    if (status === 'not_applicable') continue;
    if (status !== 'passed') break;
    reached = level;
  }
  return reached;
}

export const levelIndex = (level: Level | 'none'): number => (level === 'none' ? -1 : LEVELS.indexOf(level));

/**
 * Whether a contract check (L2) has anything to compare for this change: a changed repo provides or consumes an API, or
 * another repo in the service map depends on a changed repo. When it does, having no contract checks is a gap (`not_run`);
 * when it does not, L2 does not apply (`not_applicable`) and must not cap the level reached.
 */
export function contractApplies(
  changed: { name: string; consumes: string[]; contract: { provides?: unknown; consumes?: unknown } }[],
  allRepos: { consumes: string[] }[],
): boolean {
  return changed.some((r) => Boolean(r.contract.provides) || Boolean(r.contract.consumes) || r.consumes.length > 0 || allRepos.some((o) => o.consumes.includes(r.name)));
}
