import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { CoverageResult } from '../../design/coverage.js';
import type { Context, RepoConfig } from '../../config.js';
import type { Level } from '../../plan/schema.js';
import type { Recap } from '../../primitives/recap.js';
import type { SecurityResult } from '../../security/bump.js';
import type { ExecResult } from '../../util/exec.js';
import type { CheckCache } from '../cache.js';
import type { CheckRunner } from './../check-runner.js';
import type { Workbench, JourneyResult } from '../docker.js';
import type { Check, Flag, LevelResult, SealedResult, VisualResult } from '../evidence.js';
import { INFRA_NOTE_PREFIX } from '../infra.js';
import { isConfigured } from '../ladder.js';
import type { InfraState } from '../infra-state.js';
import type { RequirementFacts } from '../requirements.js';
import type { NewTestRun } from '../test-run.js';
import type { VerifyInput } from '../verifier.js';

/** One service of the workspace, materialised at its base commit and (when the change touches it) at its candidate. */
export interface Repo {
  name: string;
  cfg: RepoConfig;
  changed: boolean;
  baseSha: string;
  headSha: string;
  dirs: { base: string; cand: string };
  trees: { base: string; cand: string };
  /** The toolchain image this repo's checks run in. */
  image: string;
  benches: { base: Workbench; cand: Workbench };
  installs: { base?: ExecResult; cand?: ExecResult };
}

export interface JourneySet {
  name: string;
  dir: string;
  /** Strip everything but case number and pass/fail before the result leaves the stack run. */
  sealed?: boolean;
}

export interface StackValue {
  booted: boolean;
  detail: string;
  /** Time from start to a booted stack, then the whole run including journeys. A reused result carries the original run's times. */
  bootMs?: number;
  durationMs: number;
  sets: Record<string, JourneyResult[] | null>;
  /** Why a public set could not run, when browser or transport trouble stopped it. */
  infra?: string;
  /** Why the stack never came up, when Docker or the registry misbehaved (not the change): the level is then not run, never failed. */
  bootInfra?: string;
}

export const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
export const safe = (id: string): string => id.replace(/[^\w.-]+/g, '_');

/** A check the plane worked out itself from what it already knows, rather than by running a command. */
export const derived = (id: string, repo: string | undefined, command: string, passed: boolean, note?: string, durationMs = 0): Check => ({
  id,
  repo,
  command,
  exitCode: passed ? 0 : 1,
  passed,
  durationMs,
  note,
});

/**
 * Everything one verification run shares, and what its levels have found so far. The level modules in this folder each take the run and
 * add to it; `verify()` sequences them and then reads the result. It is a plain record with one rule, in `level`: a level that failed
 * for a reason of its own stops the levels above it.
 *
 * What a caller must know: the fields are set as the run goes, in the order `verify()` calls the levels. A level that finds nothing
 * leaves its field as it was. Nothing here talks to Docker; the bench seam is behind `runner`, and what the run learned about Docker is
 * in `infra`.
 */
export class PlaneRun {
  readonly levels: LevelResult[] = [];
  readonly flags: Flag[] = [];
  blocked = false;
  readonly recaps: Recap[] = [];
  readonly reproChecks: Check[] = [];
  /** Changed test files whose set failed on the base commit and passed on the candidate (the R1 pair), for the requirements table. */
  readonly r1Tests: { repo: string; path: string }[] = [];
  /** What the plane learned about each test file the patch added or changed: collected by the runner, and (feature, chore) failing on the base. */
  readonly newTestRuns: NewTestRun[] = [];
  reqFacts: Pick<RequirementFacts, 'changed' | 'changedTests' | 'unitsPassed' | 'patch'> | undefined;
  r1 = false;
  failedOnBase: boolean | null = null;
  passedOnCandidate: boolean | null = null;
  security: SecurityResult | undefined;
  readonly overlays: { repo: string; passed: boolean | null; detail: string }[] = [];
  visual: VisualResult | undefined;
  criteriaResult: CoverageResult | undefined;
  sealed: SealedResult;
  /** Acceptance cases for this ticket: written by a person into the workspace, mounted only in the journey container. */
  readonly acceptanceDir: string;
  readonly acceptanceFiles: string[];
  readonly acceptanceRequired: boolean;
  acceptance: SealedResult | undefined;
  /** Spec to use for each provider: the candidate's generated one if it changed, else the committed base one. */
  readonly specs: Record<string, string> = {};
  /** Browser errors the profiles say are expected, counted and shown as "expected, ignored", never silently dropped. */
  browserIgnored = 0;
  /** What the unused-code check found per repo, for the vulnerability check to read. */
  readonly unusedReports = new Map<string, { base?: import('../unused.js').UnusedReport; cand?: import('../unused.js').UnusedReport }>();
  readonly changed: Repo[];
  readonly stacked: Repo[];

  constructor(
    readonly ctx: Context,
    readonly input: VerifyInput,
    readonly repos: Record<string, Repo>,
    readonly runner: CheckRunner,
    readonly infra: InfraState,
    readonly progress: (line: string) => void,
    readonly cache: CheckCache,
    readonly logs: string,
    readonly work: string,
  ) {
    this.changed = Object.values(repos).filter((r) => r.changed);
    // A repo with no stack is checked at L0-L2 only. Everything below that boots or builds a stack skips it.
    this.stacked = Object.values(repos).filter((r) => r.cfg.stack);
    this.sealed =
      this.stacked.length === 0
        ? { status: 'did_not_run', total: 0, passed: 0, failedCases: [], reason: 'no repo in this workspace has a stack', notApplicable: true }
        : { status: 'did_not_run', total: 0, passed: 0, failedCases: [], reason: 'the full stack was not started' };
    this.acceptanceDir = join(ctx.paths.workspace, 'acceptance', input.ticket);
    this.acceptanceFiles = existsSync(this.acceptanceDir) ? readdirSync(this.acceptanceDir).filter((f) => f.endsWith('.json')) : [];
    this.acceptanceRequired = input.ticketKind === 'feature';
    this.acceptance = this.acceptanceFiles.length
      ? { status: 'did_not_run', total: this.acceptanceFiles.length, passed: 0, failedCases: [], reason: 'the full stack was not started' }
      : this.acceptanceRequired
        ? { status: 'did_not_run', total: 0, passed: 0, failedCases: [], reason: 'no acceptance cases exist for this ticket' }
        : undefined;
  }

  async stopBenches(): Promise<void> {
    for (const r of Object.values(this.repos)) {
      await r.benches.base.stop();
      await r.benches.cand.stop();
    }
  }

  /** Why a level has no checks when a changed repo has none configured, or null when every repo has one. */
  notConfiguredNote(changed: Repo[], which: 'l0' | 'l1', what: string): string | null {
    const missing = changed.filter((r) => !isConfigured(r.cfg.commands[which])).map((r) => r.name);
    return missing.length > 0 ? `no ${what} is configured for ${missing.join(', ')}, so nothing was checked at this level` : null;
  }

  /** Runs one level, records its result, and says whether it passed. A level below a failed one is not run. */
  async level(name: Level, fn: () => Promise<Check[]>, emptyNote: string, applicable = true): Promise<boolean> {
    if (this.blocked) {
      this.levels.push({ level: name, status: 'not_run', checks: [], note: 'not run: a lower level failed' });
      return false;
    }
    const checks = await fn();
    // A level whose only failures are Docker or registry faults was not checked at all: "not run", never "failed".
    const bad = checks.filter((c) => !c.passed);
    const infraOnly = bad.length > 0 && bad.every((c) => c.infra);
    const status = checks.length === 0 ? (applicable ? 'not_run' : 'not_applicable') : infraOnly ? 'not_run' : checks.every((c) => c.passed) ? 'passed' : 'failed';
    this.levels.push({ level: name, status, checks, note: checks.length === 0 ? emptyNote : infraOnly ? `${INFRA_NOTE_PREFIX}${[...new Set(bad.map((c) => c.infra))].join('; ')}` : undefined });
    // A level that is red only because the base commits are red does not hide the levels above it. The gate still
    // flags it, and the reached level stops there.
    if (status === 'failed' && checks.some((c) => !c.passed && !c.baselineRed)) this.blocked = true;
    return status === 'passed';
  }
}
