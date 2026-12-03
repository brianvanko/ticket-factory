import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExecResult } from '../util/exec.js';
import { compareToBase, failingTestsIn } from './baseline.js';
import type { CheckCache } from './cache.js';
import type { Check } from './evidence.js';
import type { detectRunner } from './overlay.js';
import { fileOutcomes, type FileOutcome } from './test-run.js';

/**
 * The check runner: one module that owns running a command in a repo's toolchain container and turning what happened into a
 * `Check`. It owns install-once-per-container, removing a stale result file before a generator runs, the cache key and what is
 * worth remembering, copy-out of the result file, and the comparison with the base commit when a candidate check fails.
 *
 * What a caller must know:
 * - `run` installs first and never throws on a failing command; a failed install comes back as `installFailed`, never as a result
 *   of the command. A timeout and an install failure are never cached. The cache key is built here from content (image, tree, install
 *   command, command, env, `key`, files asked about); callers add to it only through `key` and `env`. `runEnv` reaches the command but
 *   is never keyed.
 * - `check` adds what a failure MEANS, as data (`on`): the default for both a failing exit and a timeout is `fail`; an advisory
 *   caller says `flag` or `not-run`, so it cannot fail a gate by construction. `baseline: 'compare'` re-runs a failed candidate check
 *   on the base commits and records `baselineRed` when every failing test is inherited.
 * - Calls on one repo are serial. The caller stops the benches (`stop`) when it is done with a side.
 *
 * Seams (both real, each with two adapters): the bench (`RunBench`: Docker's `Workbench`, and the in-memory `FakeBench`) and the
 * cache (`CheckCache` on disk, and `MemoryCache`). Infra classification and the baseline comparison are plain modules, not seams.
 */
export type Side = 'base' | 'cand';

/** The part of a container the runner uses. `Workbench` satisfies it; `FakeBench` is the second adapter. */
export interface RunBench {
  readonly running: boolean;
  exec(command: string, opts?: { env?: Record<string, string>; logFile?: string; timeoutMs?: number }): Promise<ExecResult>;
  copyOut(containerPath: string, hostPath: string): Promise<boolean>;
  stop(): Promise<void>;
}

/** The part of a cache the runner uses. `CheckCache` (disk) and `MemoryCache` both satisfy it. */
export type RunCache = Pick<CheckCache, 'through'>;

/** What the runner needs to know about a repo. The plane's own repo record satisfies it. */
export interface BenchRepo {
  name: string;
  cfg: { commands: { install: string } };
  image: string;
  trees: { base: string; cand: string };
  benches: { base: RunBench; cand: RunBench };
  installs: { base?: ExecResult; cand?: ExecResult };
}

export interface RunValue {
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
  tail: string;
  collected: string | null;
  /** True when dependencies could not be installed, so the command itself never ran. */
  installFailed: boolean;
  /** What the runner's own output says about each file the run was asked about (see test-run.ts). */
  outcomes?: Record<string, FileOutcome>;
}

export type RunResult = RunValue & { cached: boolean; logFile: string };

export interface RunOptions {
  env?: Record<string, string>;
  /** Passed to the command but kept out of the cache key (a random password). */
  runEnv?: Record<string, string>;
  key?: unknown[];
  prepare?: () => Promise<void>;
  collect?: string;
  expectFail?: boolean;
  isInstall?: boolean;
  timeoutMs?: number;
  /** Read the runner's per-file result lines for these files. */
  outcomesFor?: { files: string[]; runner: ReturnType<typeof detectRunner> };
}

const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
const safe = (id: string): string => id.replace(/[^\w.-]+/g, '_');
export const tail = (r: ExecResult): string => (r.stderr + '\n' + r.stdout).trim().split('\n').slice(-6).join(' | ').slice(-400);

/** The cache key schema. Changing it throws away every remembered result, so a test pins it. */
export const BENCH_KEY_VERSION = 'bench/5';

export interface RunnerDeps {
  cache: RunCache;
  /** Where each command's log goes. */
  logs: string;
  /** Where files copied out of a container land. */
  work: string;
  timeoutMs: number;
  progress?: (line: string) => void;
}

/** What a failure means for a check. `fail` makes it a failed check, `flag` an advisory finding, `not-run` says nothing was learned. */
export type Meaning = 'fail' | 'flag' | 'not-run';
export interface OnTable {
  exit?: Meaning;
  timeout?: Meaning;
  /**
   * What it means when the command succeeded but the result file it was asked to write (`run.collect`) is not there. Not judged when
   * absent: a caller that reads the file itself keeps doing so. `fail` makes the check fail; `flag` and `not-run` leave it unfailed.
   */
  unreadable?: Meaning;
}

/** What an advisory check says: nothing it finds, and nothing that stops it, can fail a gate. */
export const ADVISORY: OnTable = { exit: 'not-run', timeout: 'not-run', unreadable: 'not-run' };

export interface CheckSpec {
  id: string;
  repo: BenchRepo;
  command: string;
  side?: Side;
  /** Rare options: env, key, collect, prepare, expectFail, isInstall, timeoutMs, outcomesFor. */
  run?: RunOptions;
  on?: OnTable;
  /** `compare`: a failed candidate check is run again on the base commits (with `baselineRun` options when given). */
  baseline?: 'compare';
  baselineRun?: RunOptions;
  /**
   * For a check whose pass condition is not the exit code (it is read from the runner's per-file lines). When given it alone decides
   * whether the check is ok; `on` still says what not being ok means.
   */
  passes?: (v: RunResult) => boolean;
}

export type Status = 'passed' | 'failed' | 'flagged' | 'not-run';

export interface Verdict {
  check: Check;
  value: RunResult;
  status: Status;
}

export class CheckRunner {
  constructor(private readonly deps: RunnerDeps) {}

  async install(r: BenchRepo, side: Side): Promise<ExecResult> {
    // A stopped container is gone with its installed dependencies; the next one needs its own install.
    if (!r.benches[side].running) delete r.installs[side];
    r.installs[side] ??= await r.benches[side].exec(r.cfg.commands.install, { logFile: join(this.deps.logs, safe(`install-${r.name}-${side}`) + '.log'), timeoutMs: this.deps.timeoutMs });
    return r.installs[side];
  }

  /** Runs a command in a repo's container, after install. Cached by tree content and inputs. */
  async run(r: BenchRepo, side: Side, id: string, command: string, o: RunOptions = {}): Promise<RunResult> {
    const logFile = join(this.deps.logs, `${safe(id)}.log`);
    const { value, cached } = await this.deps.cache.through<RunValue>(
      [BENCH_KEY_VERSION, r.image, r.trees[side], r.cfg.commands.install, command, o.env ?? {}, o.key ?? [], o.outcomesFor?.files ?? []],
      async () => {
        this.deps.progress?.(`${id}: ${command}`);
        const installed = await this.install(r, side);
        if (o.isInstall || installed.code !== 0) {
          return { exitCode: installed.code, durationMs: installed.durationMs, timedOut: installed.timedOut, tail: `install: ${tail(installed)}`, collected: null, installFailed: installed.code !== 0 };
        }
        await o.prepare?.();
        // A generated file must be produced by this run. The checkout already holds the committed copy, so without this a
        // generator that exits 0 and writes nothing would "produce" the stale file and pass the freshness check.
        if (o.collect && !o.collect.startsWith('/tmp/')) {
          const removed = await r.benches[side].exec(`rm -f -- ${shq(o.collect)}`, { timeoutMs: 60_000 });
          // If the committed copy cannot be removed, a generator that writes nothing would "produce" the stale file and pass
          // the freshness check. So this is a failed check, not something to carry on past.
          if (removed.code !== 0) return { exitCode: 1, durationMs: removed.durationMs, timedOut: false, tail: `could not remove the committed ${o.collect} before generating it, so a stale copy could pass: ${removed.stderr.trim().slice(0, 200)}`, collected: null, installFailed: false };
        }
        const res = await r.benches[side].exec(command, { env: { ...o.env, ...o.runEnv }, logFile, timeoutMs: o.timeoutMs ?? this.deps.timeoutMs });
        let collected: string | null = null;
        if (o.collect && res.code === 0) {
          const out = join(this.deps.work, 'collected', safe(id));
          if (await r.benches[side].copyOut(o.collect, out)) collected = readFileSync(out, 'utf8');
        }
        const outcomes = o.outcomesFor ? fileOutcomes(`${res.stdout}\n${res.stderr}`, o.outcomesFor.files, o.outcomesFor.runner) : undefined;
        return { exitCode: res.code, durationMs: res.durationMs, timedOut: res.timedOut, tail: tail(res), collected, installFailed: false, ...(outcomes ? { outcomes } : {}) };
      },
      // An install failure is infrastructure, not a result. Never remember it.
      (v) => !v.timedOut && !v.installFailed && (o.expectFail ? v.exitCode !== 0 : v.exitCode === 0),
    );
    return { ...value, cached, logFile };
  }

  /**
   * Runs one check and says what its outcome means. A check is "ok" when its command exited 0 (or, with `expectFail`, exited non-zero),
   * its install worked and it did not time out. When it is not ok, `on` decides the meaning: `fail` (the default, for a failing exit and
   * for a timeout alike) makes a failed check; `flag` and `not-run` are for advisory callers and never produce a failed check, so an
   * advisory check cannot fail a gate. `baseline: 'compare'` runs a failed candidate check again on the base commits.
   */
  async check(c: CheckSpec): Promise<Verdict> {
    const side = c.side ?? 'cand';
    const value = await this.run(c.repo, side, c.id, c.command, c.run);
    const expectFail = c.run?.expectFail === true;
    const ran = !value.installFailed && !value.timedOut && (expectFail ? value.exitCode !== 0 : value.exitCode === 0);
    let ok = c.passes ? c.passes(value) : ran;
    let meaning: Meaning = value.timedOut ? (c.on?.timeout ?? 'fail') : (c.on?.exit ?? 'fail');
    // The command worked but the file it was asked to write is not there: what that means is the caller's to say.
    if (!c.passes && ran && c.run?.collect && value.collected === null && c.on?.unreadable) {
      ok = false;
      meaning = c.on.unreadable;
    }
    const status: Status = ok ? 'passed' : meaning === 'fail' ? 'failed' : meaning === 'flag' ? 'flagged' : 'not-run';
    // A flagged or not-run check is not a failed one: it is evidence for a person, so it never counts against the gate.
    let check = this.toCheck(c.id, c.repo.name, c.command, value, status !== 'failed');
    if (status === 'flagged' || status === 'not-run') {
      check = { ...check, note: [status === 'flagged' ? 'flagged' : 'not run', value.tail, check.note].filter(Boolean).join('; ').slice(0, 600) };
    }
    if (status === 'failed' && c.baseline === 'compare') check = await this.withBaseline(c.repo, check, c.id, c.command, c.baselineRun);
    return { check, value, status };
  }

  toCheck(id: string, repo: string | undefined, command: string, v: RunResult, passed = v.exitCode === 0): Check {
    return {
      id,
      repo,
      command,
      exitCode: v.exitCode,
      passed,
      durationMs: v.durationMs,
      logFile: v.cached ? undefined : v.logFile,
      note: [v.cached ? 'result reused for an identical tree' : '', passed ? '' : v.tail].filter(Boolean).join('; ') || undefined,
    };
  }

  /**
   * A candidate check that failed is run again on the base commits. If the base fails the same command, the
   * failure may not be the change's doing. With test ids in both logs the two sets are compared, so a test that
   * fails only on the candidate is a real failure of the change. Without ids (a runner whose output is not
   * recognised) only the exit codes are compared, and the gate says so.
   */
  async withBaseline(r: BenchRepo, check: Check, id: string, command: string, o?: RunOptions): Promise<Check> {
    if (check.passed) return check;
    const onBase = await this.run(r, 'base', `${id}:on-base`, command, o);
    const baseFails = !onBase.installFailed && !onBase.timedOut && onBase.exitCode !== 0;
    await r.benches.base.stop();
    const verdict = compareToBase(failingTestsIn(check.logFile), failingTestsIn(onBase.logFile), baseFails);
    if (verdict.added.length > 0 && verdict.byTest) {
      return { ...check, note: [check.note, `${verdict.added.length} test(s) fail only on the candidate: ${verdict.added.slice(0, 5).join(', ')}`].filter(Boolean).join('; ') };
    }
    if (!verdict.inherited) return check;
    return { ...check, baselineRed: true, note: [check.note, verdict.byTest ? 'every failing test also fails on the base commits' : 'the same command also fails on the base commits (failing tests could not be compared by name)'].filter(Boolean).join('; ') };
  }
}
