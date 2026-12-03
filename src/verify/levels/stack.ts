import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inWorkspace } from '../../config.js';
import { workspaceNoiseRules } from '../../profile/noise.js';
import { loadProfile } from '../../profile/load.js';
import { run as docker } from '../../util/exec.js';
import { Semaphore } from '../../util/semaphore.js';
import { splitObserved, type NoiseRule } from '../browser-noise.js';
import { hashPaths, sha256 } from '../cache.js';
import { tail, type Side } from '../check-runner.js';
import { buildImage, ensureFactoryImage, imageExists, StackSession, type JourneyResult } from '../docker.js';
import type { Check } from '../evidence.js';
import { INFRA_NOTE_PREFIX, classifyInfra, dockerResponds, withInfraRetries } from '../infra.js';
import { hiddenLiterals, redactResults } from '../sealed-scrub.js';
import { derived, safe, type JourneySet, type PlaneRun, type Repo, type StackValue } from './context.js';

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export const infraCheck = (c: Check, reason: string | undefined): Check => (reason ? { ...c, infra: reason, note: `${INFRA_NOTE_PREFIX}${reason}${c.note ? `; ${c.note}` : ''}`.slice(0, 600) } : c);

/**
 * The levels that boot a stack: L3 (each repo's own profile), L4 (the full stack with the hidden cases, the everyday journeys and the
 * repro journey) and the repro journey on the base commits. They build images, boot stacks and run journeys, so they are the only levels
 * that meet Docker's image and network faults. What a run learned about those faults is in `run.infra`, shared with the check runner.
 *
 * What a caller must know: call `prepare()` once, after the checks that need no stack and before `l3()`. `l3()` and `l4()` record their
 * level on the run; `reproOnBase()` runs after `l4()`. An image or boot that failed for a Docker or registry reason is "not run", never
 * failed. Hidden cases get their own stack, and anything of theirs that shows in public text is removed here.
 */
export class Stack {
  private readonly images = new Map<string, { ok: boolean; tag: string; detail: string; infra?: string }>();
  /** Images this verification built. */
  private readonly builtHere = new Set<string>();
  private readonly probeEnv: Record<string, string>;
  /** Literals from the hidden case files, scrubbed from any public output a stack produces. */
  private hiddenLits: string[] = [];
  /** Stacks are independent (own project name, own volumes, no host ports), so a few may run at once. */
  private readonly stackSlots: Semaphore;
  private readonly factoryInputs: string;
  private readonly journeyImage: string;
  private readonly infraRetries: number;
  private readonly infraBackoffMs: number;
  /** Browser errors the profiles say are expected. Counted and shown as "expected, ignored", never silently dropped. */
  private readonly noiseRules: NoiseRule[];
  private reproDir = '';
  private l4Settings: string[] = [];
  private l4cfg: { profile: string; journeys: string; sealed?: string } = { profile: 'full', journeys: 'l4' };
  private sealedDir = '';
  private sealedFiles: string[] | null = null;

  constructor(private readonly run: PlaneRun) {
    const { config, paths } = run.ctx;
    const { work } = run;
    this.journeyImage = config.verification.journeyImage;
    this.infraRetries = config.verification.infraRetries;
    this.infraBackoffMs = config.verification.infraBackoffSeconds * 1000;
    this.stackSlots = new Semaphore(config.verification.stackConcurrency);
    this.factoryInputs = hashPaths([paths.stack, paths.workspaceStack, join(paths.root, 'verification/runner'), join(paths.root, 'docker/journey')]) + this.journeyImage;
    this.noiseRules = workspaceNoiseRules(paths.workspace, Object.keys(run.ctx.serviceMap.repos));
    const probeSet: Record<string, { service: string; sql: string }> = {};
    for (const name of Object.keys(this.run.repos)) {
      if (!existsSync(join(paths.profiles, name, 'profile.yaml'))) continue;
      try {
        for (const [n, pr] of Object.entries(loadProfile(paths.workspace, name).profile.probes)) probeSet[n] = { service: pr.service, sql: pr.sql };
      } catch {
        // An invalid profile is already flagged where route coverage is checked.
      }
    }
    const probesFile = join(work, 'probes.json');
    writeFileSync(probesFile, JSON.stringify(probeSet));
    const probeEnv: Record<string, string> = Object.keys(probeSet).length > 0 ? { PROBES_FILE_HOST: probesFile, PROBES_SHA: sha256(JSON.stringify(probeSet)) } : {};
    this.probeEnv = probeEnv;
  }

  /** A repo with no stack is checked at L0-L2 only. Everything below that boots or builds a stack skips it. */
  private stackOf(r: Repo): NonNullable<Repo['cfg']['stack']> {
    if (!r.cfg.stack) throw new Error(`${r.name} has no stack`);
    return r.cfg.stack;
  }

  private dockerfileHash(r: Repo): string {
    return sha256(readFileSync(inWorkspace(this.run.ctx.paths, this.stackOf(r).dockerfile)));
  }

  private imageTag(r: Repo, side: Side): string {
    return `factory-stack-${r.name}:${r.trees[side].slice(0, 12)}-${this.dockerfileHash(r).slice(0, 8)}`;
  }

  /** Images this verification built. Removed as soon as nothing later in the run needs them, to bound disk use. */
  async dropImages(keep: (tag: string) => boolean = () => false): Promise<void> {
    const tags = [...this.builtHere].filter((t) => !keep(t));
    for (const t of tags) this.builtHere.delete(t);
    if (tags.length) await docker('docker', ['rmi', ...tags]);
  }

  private async ensureImage(r: Repo, side: Side): Promise<{ ok: boolean; tag: string; detail: string; infra?: string }> {
    const { paths } = this.run.ctx;
    const logs = this.run.logs;
    const tag = this.imageTag(r, side);
    if (!this.images.has(tag) || (this.images.get(tag)!.ok && !(await imageExists(tag)))) {
      if (await imageExists(tag)) {
        this.images.set(tag, { ok: true, tag, detail: 'image reused' });
      } else {
        if (this.run.infra.down) return { ok: false, tag, detail: `image not built: ${this.run.infra.down}`, infra: this.run.infra.down };
        this.run.progress(`building image for ${r.name} (${side})`);
        const { result: built, verdict } = await withInfraRetries(
          () => buildImage(tag, inWorkspace(paths, this.stackOf(r).dockerfile), r.dirs[side], join(logs, safe(`build-${r.name}-${side}`) + '.log')),
          async (b) => (b.code === 0 ? { infra: false } : classifyInfra(`${b.stderr}\n${b.stdout}`, { timedOut: b.timedOut, daemonResponds: b.timedOut ? await dockerResponds() : undefined })),
          { retries: this.infraRetries, backoffMs: this.infraBackoffMs, onRetry: (v) => this.run.progress(`image for ${r.name} (${side}): Docker problem (${v.reason}); trying again`) },
        );
        const infra = built.code !== 0 && verdict.infra ? verdict.reason : undefined;
        if (infra) {
          this.run.infra.record(infra, verdict.global);
        }
        this.images.set(tag, { ok: built.code === 0, tag, detail: built.code === 0 ? 'image built' : `image build failed: ${tail(built)}`, ...(infra ? { infra } : {}) });
        if (built.code === 0) this.builtHere.add(tag);
      }
    }
    return this.images.get(tag)!;
  }

  /** Reads the stack settings and the hidden cases' literals. Called once, before the first stack boots. */
  prepare(): void {
    const { paths } = this.run.ctx;
    this.reproDir = join(this.run.input.outDir, 'repro');
    if (this.run.input.plan.repro) {
      mkdirSync(this.reproDir, { recursive: true });
      writeFileSync(join(this.reproDir, '001-repro.json'), JSON.stringify(this.run.input.plan.repro, null, 2));
    }
    this.l4Settings = [...new Set(this.run.stacked.map((r) => JSON.stringify(this.stackOf(r).l4 ?? { profile: 'full', journeys: 'l4' })))];
    this.l4cfg = JSON.parse(this.l4Settings[0] ?? JSON.stringify({ profile: 'full', journeys: 'l4' })) as { profile: string; journeys: string; sealed?: string };
    // Sealed cases belong to a stack: a repo with its own full stack names its own folder, so another stack's cases never run on it.
    this.sealedDir = this.l4cfg.sealed ? join(paths.workspace, 'sealed', this.l4cfg.sealed) : paths.sealed;
    this.sealedFiles = existsSync(this.sealedDir) ? readdirSync(this.sealedDir).filter((f) => f.endsWith('.json')) : null;
    // Known before the first stack boots, so that every public run scrubs the hidden cases' values from its failure text, and
    // so L3 and the L4 everyday journeys, which boot the same stack, share one boot (the cache key includes these values).
    this.hiddenLits = hiddenLiterals([this.sealedDir, this.run.acceptanceDir], [join(paths.journeys, this.l4cfg.journeys), this.reproDir]);
  }

  /** Boots one profile of the stack, runs journey sets against it, tears it down. */
  private async stackRun(label: string, profile: string, env: Record<string, string>, sets: JourneySet[], keepFailures: boolean): Promise<StackValue & { cached: boolean }> {
    const { config, paths } = this.run.ctx;
    const logs = this.run.logs;
    env = { ...env, ...this.probeEnv };
    const key = ['stack', profile, { ...env, PROBES_FILE_HOST: undefined, ...(env.API_SPEC ? { API_SPEC: sha256(readFileSync(env.API_SPEC)) } : {}) }, this.factoryInputs, sets.map((s) => [s.name, hashPaths([s.dir])]), this.hiddenLits.length ? sha256(this.hiddenLits.join('\n')) : ''];
    const { value, cached } = await this.stackSlots.run(() => this.run.cache.through<StackValue>(
      key,
      async () => {
        const started = Date.now();
        let detail = '';
        if (this.run.infra.down) return { booted: false, detail: `not started: ${this.run.infra.down}`, durationMs: 0, sets: {}, bootInfra: this.run.infra.down };
        if (!(await imageExists(this.journeyImage))) this.run.progress(`building ${this.journeyImage} (headless browser; slow the first time)`);
        // The journey runner image is a Docker build too: an infrastructure fault there is retried, and only a real build error is thrown.
        for (let tries = 0; ; tries++) {
          try {
            await ensureFactoryImage(this.journeyImage, paths.root, 'journey', join(logs, 'journey-image.log'));
            break;
          } catch (err) {
            const verdict = classifyInfra(err instanceof Error ? err.message : String(err));
            if (!verdict.infra) throw err;
            if (tries >= this.infraRetries) {
              this.run.infra.record(verdict.reason!, verdict.global);
              return { booted: false, detail: `the journey runner image could not be built: ${verdict.reason}`, durationMs: Date.now() - started, sets: {}, bootInfra: verdict.reason };
            }
            this.run.progress(`${label}: Docker problem while building ${this.journeyImage} (${verdict.reason}); trying again`);
            await pause(this.infraBackoffMs * (tries + 1));
          }
        }
        let infraReason: string | undefined;
        let globalFault = false;
        let maxAttempts = 2;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          this.run.progress(`${label}: booting stack profile "${profile}"${attempt ? ' (retry)' : ''}`);
          const session = new StackSession(paths.stack, profile, { ...env, JOURNEY_IMAGE: this.journeyImage }, join(logs, `${safe(label)}-stack.log`), { dir: paths.workspace, stackDir: paths.workspaceStack });
          try {
            const up = await session.up(config.verification.stackBootTimeoutSeconds);
            const bootMs = Date.now() - started;
            detail = up.detail;
            if (!up.ok) {
              await session.logs();
              const verdict = classifyInfra(`${up.raw ?? ''}\n${up.detail}`, { timedOut: up.timedOut, daemonResponds: up.timedOut ? await dockerResponds() : undefined });
              infraReason = verdict.infra ? verdict.reason : undefined;
              globalFault = verdict.infra === true && verdict.global === true;
              if (verdict.infra) {
                // The usual one retry for a flaky stack becomes up to `this.infraRetries` for a Docker problem, with a pause between tries.
                maxAttempts = Math.max(maxAttempts, 1 + this.infraRetries);
                if (attempt + 1 < maxAttempts) {
                  this.run.progress(`${label}: Docker problem (${verdict.reason}); trying again`);
                  await pause(this.infraBackoffMs * (attempt + 1));
                }
              }
              continue;
            }
            const out: StackValue['sets'] = {};
            for (const set of sets) {
              const results = await session.journeys(set.dir, set.sealed ? undefined : join(logs, 'screenshots', safe(`${label}-${set.name}`)));
              out[set.name] = set.sealed && results ? results.map((r, i) => ({ file: String(i + 1), name: `case ${i + 1}`, passed: r.passed, failures: [] })) : redactResults(results, this.hiddenLits);
            }
            return { booted: true, detail, bootMs, durationMs: Date.now() - started, sets: out, ...(session.infra.length ? { infra: session.infra.slice(0, 2).join(' | ').slice(0, 300) } : {}) };
          } finally {
            await session.down();
          }
        }
        // Flaky stacks: one retry, then the level is marked as not reached. A Docker fault that outlasted its retries is not "failed".
        if (infraReason) {
          this.run.infra.record(infraReason, globalFault);
        }
        return { booted: false, detail, durationMs: Date.now() - started, sets: {}, ...(infraReason ? { bootInfra: infraReason } : {}) };
      },
      (v) => v.booted && Object.values(v.sets).every((s) => s !== null && (keepFailures || s.every((j) => j.passed))),
    ));
    return { ...value, cached };
  }

  private journeyCheck(id: string, repo: string | undefined, results: JourneyResult[] | null | undefined, command: string, cached: boolean, why?: string, durationMs = 0): Check {
    // "Could not run" is not "failed": a journey the browser or network stopped says nothing about the application.
    if (!results) return derived(id, repo, command, false, why ? `could not run (infrastructure, not an application failure): ${why}` : 'the journey runner produced no result');
    const failures = results.flatMap((j) => j.failures);
    const inBrowser = results.filter((j) => j.browser).length;
    const seen = [...new Set(results.flatMap((j) => j.observed ?? []))];
    // Errors seen in the browser do not fail a journey, but a human must look at them before this is trusted. The ones the
    // profile says are expected are counted and shown as such; only the others flag.
    const split = new Map(results.map((j) => [j, splitObserved(j.observed ?? [], this.noiseRules)] as const));
    this.run.browserIgnored += [...split.values()].reduce((n, x) => n + x.expected.length, 0);
    const passedWithErrors = results.filter((j) => j.passed && (split.get(j)?.unexpected.length ?? 0) > 0);
    if (passedWithErrors.length > 0) {
      const seenAll = [...new Set(passedWithErrors.flatMap((j) => split.get(j)?.unexpected ?? []))].slice(0, 4).join(' | ');
      // The everyday journeys are not run on the base commits, so there is nothing to compare with: say so, do not guess.
      const detail = `${id}: ${passedWithErrors.length} passing journey(s) (${passedWithErrors.map((j) => j.file.replace(/\.json$/, '')).join(', ')}) saw in the browser: ${seenAll} (not compared with the base: these journeys were not run on the base commits)`;
      if (!this.run.flags.some((f) => f.detail === detail)) this.run.flags.push({ kind: 'browser-errors-seen', repo, detail });
    }
    const blocked = [...new Set(results.flatMap((j) => j.external ?? []))];
    const note = [cached ? 'result reused for identical inputs' : '', results.length === 0 ? 'no journey files' : '', inBrowser ? `${inBrowser} of ${results.length} journey(s) in a real browser` : '', ...failures.slice(0, 3), seen.length ? `seen in the browser (not judged): ${seen.slice(0, 3).join(' | ')}` : '', blocked.length ? `outside hosts the page tried to reach (blocked by design): ${blocked.slice(0, 5).join(', ')}` : ''].filter(Boolean).join('; ');
    return derived(id, repo, command, results.length > 0 && failures.length === 0, note || undefined, durationMs);
  }

  private async stackEnv(side: Side): Promise<{ env: Record<string, string>; problem?: string; infra?: string }> {
      const env: Record<string, string> = {};
      for (const r of this.run.stacked) {
        const img = await this.ensureImage(r, side);
        if (!img.ok) return { env, problem: `${r.name}: ${img.detail}`, ...(img.infra ? { infra: img.infra } : {}) };
        env[this.stackOf(r).imageEnv] = img.tag;
      }
      return { env };
  }

  /** L3: each changed repo with a stack boots its own profile and runs its journeys. */
  async l3(): Promise<boolean> {
    const { paths } = this.run.ctx;
    return this.run.level(
      'L3',
      async () => {
        const checks: Check[] = [];
        for (const r of this.run.changed.filter((x) => x.cfg.stack)) {
          const { profile, journeys, specEnv } = this.stackOf(r).l3;
          const img = await this.ensureImage(r, 'cand');
          const bootId = `L3:${r.name}:boot`;
          if (!img.ok) {
            checks.push(infraCheck(derived(bootId, r.name, `docker build (${this.stackOf(r).dockerfile})`, false, img.detail), img.infra));
            continue;
          }
          const env: Record<string, string> = { [this.stackOf(r).imageEnv]: img.tag };
          const provider = r.cfg.contract.consumes?.from;
          if (specEnv && provider && this.run.specs[provider]) env[specEnv] = this.run.specs[provider];
          const run = await this.stackRun(`L3-${r.name}`, profile, env, [{ name: 'journeys', dir: join(paths.journeys, journeys) }], false);
          checks.push(infraCheck(derived(bootId, r.name, `compose --profile ${profile} up`, run.booted, run.booted ? undefined : run.detail, run.bootMs ?? run.durationMs), run.booted ? undefined : run.bootInfra));
          if (run.booted) checks.push(this.journeyCheck(`L3:${r.name}:journeys`, r.name, run.sets.journeys, `journeys/${journeys} against profile ${profile}`, run.cached, run.infra, Math.max(0, run.durationMs - (run.bootMs ?? 0))));
        }
        return checks;
      },
      'no repo in this change has a stack to boot',
    );
  }

  /** L4: the full stack: the hidden cases, the everyday journeys and the repro journey, each from a fresh seed. */
  async l4(): Promise<boolean> {
    const { paths } = this.run.ctx;
    return this.run.level(
      'L4',
      async () => {
        if (this.run.stacked.length === 0) return [];
        if (this.l4Settings.length > 1) return [derived('L4:stack:boot', undefined, 'stack settings', false, 'the this.run.repos in this change name different full-stack profiles')];
        const cand = await this.stackEnv('cand');
        if (cand.problem) return [infraCheck(derived('L4:stack:boot', undefined, 'docker build', false, cand.problem), cand.infra)];
        // Three separate boots, each from a fresh seed with its own volumes that are removed afterwards:
        //  1. the hidden cases (sealed and this.run.acceptance): they send data a service may keep, so nothing public runs on that stack;
        //  2. the everyday journeys;
        //  3. the repro journey, so it starts from the same seed state as the repro on the base commits.
        const hidden: JourneySet[] = [];
        if (this.sealedFiles?.length) hidden.push({ name: 'sealed', dir: this.sealedDir, sealed: true });
        if (this.run.acceptanceFiles.length) hidden.push({ name: 'acceptance', dir: this.run.acceptanceDir, sealed: true });
        // The three candidate-side stacks do not depend on each other, so they start together (at most stackConcurrency run
        // at once). All three are awaited before anything is read, so no stack is left running if one of them fails.
        const settled = await Promise.allSettled([
          hidden.length ? this.stackRun('L4-hidden', this.l4cfg.profile, cand.env, hidden, true) : Promise.resolve(undefined),
          this.stackRun('L4-candidate', this.l4cfg.profile, cand.env, [{ name: 'journeys', dir: join(paths.journeys, this.l4cfg.journeys) }], false),
          this.run.input.plan.repro ? this.stackRun('R2-candidate', this.l4cfg.profile, cand.env, [{ name: 'repro', dir: this.reproDir }], false) : Promise.resolve(undefined),
        ]);
        const failed = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
        if (failed) throw failed.reason;
        const [hiddenRun, run, reproRun] = settled.map((r) => (r as PromiseFulfilledResult<(StackValue & { cached: boolean }) | undefined>).value) as [
          (StackValue & { cached: boolean }) | undefined,
          StackValue & { cached: boolean },
          (StackValue & { cached: boolean }) | undefined,
        ];
        const checks = [infraCheck(derived('L4:stack:boot', undefined, `compose --profile ${this.l4cfg.profile} up`, run.booted, run.booted ? undefined : run.detail, run.bootMs ?? run.durationMs), run.booted ? undefined : run.bootInfra)];
        if (!run.booted) return checks;
        checks.push(this.journeyCheck('L4:stack:journeys', undefined, run.sets.journeys, `journeys/${this.l4cfg.journeys} against the full stack`, run.cached, run.infra, Math.max(0, run.durationMs - (run.bootMs ?? 0))));

        if (reproRun) {
          const res = reproRun.booted ? reproRun.sets.repro : null;
          this.run.passedOnCandidate = res ? res.length > 0 && res.every((j) => j.passed) : null;
          this.run.reproChecks.push(this.journeyCheck('R2:candidate:repro-journey-passes', undefined, res, 'repro journey against the full stack at the candidate commits', reproRun.cached, reproRun.infra, reproRun.durationMs));
        }
        const hiddenSets = hiddenRun?.booted ? hiddenRun.sets : ({} as StackValue['sets']);
        if (this.run.acceptanceFiles.length) {
          const got = hiddenSets.acceptance;
          if (!got) this.run.acceptance = { status: 'did_not_run', total: this.run.acceptanceFiles.length, passed: 0, failedCases: [], reason: hiddenRun?.bootInfra ? `${INFRA_NOTE_PREFIX}${hiddenRun.bootInfra}` : 'the journey runner produced no result' };
          else if (got.length !== this.run.acceptanceFiles.length) this.run.acceptance = { status: 'did_not_run', total: this.run.acceptanceFiles.length, passed: 0, failedCases: [], reason: `the runner returned ${got.length} result(s) for ${this.run.acceptanceFiles.length} case file(s)` };
          else {
            const failedCases = got.filter((c) => !c.passed).map((c) => Number(c.file));
            this.run.acceptance = { status: failedCases.length ? 'failed' : 'passed', total: got.length, passed: got.length - failedCases.length, failedCases };
          }
        }
        if (this.sealedFiles === null) this.run.sealed = { status: 'did_not_run', total: 0, passed: 0, failedCases: [], reason: 'sealed case directory not found' };
        else if (this.sealedFiles.length === 0) this.run.sealed = { status: 'did_not_run', total: 0, passed: 0, failedCases: [], reason: 'sealed case directory has no case files' };
        else if (!hiddenSets.sealed) this.run.sealed = { status: 'did_not_run', total: this.sealedFiles.length, passed: 0, failedCases: [], reason: hiddenRun?.bootInfra ? `${INFRA_NOTE_PREFIX}${hiddenRun.bootInfra}` : 'the journey runner produced no result' };
        else if (hiddenSets.sealed.length !== this.sealedFiles.length) this.run.sealed = { status: 'did_not_run', total: this.sealedFiles.length, passed: 0, failedCases: [], reason: `the runner returned ${hiddenSets.sealed.length} result(s) for ${this.sealedFiles.length} case file(s)` };
        else {
          const failedCases = hiddenSets.sealed.filter((c) => !c.passed).map((c) => Number(c.file));
          this.run.sealed = { status: failedCases.length ? 'failed' : 'passed', total: hiddenSets.sealed.length, passed: hiddenSets.sealed.length - failedCases.length, failedCases };
        }
        return checks;
      },
      'no stack is defined',
    );
  }

  /** R2: the same journey must fail on the stack built from the base commits. */
  async reproOnBase(): Promise<void> {
    // Candidate this.images are finished with; keep only what the base stack shares with them.
    const baseTags = new Set(this.run.stacked.map((r) => this.imageTag(r, 'base')));
    await this.dropImages((t) => baseTags.has(t));
    // R2: the same journey must fail on the stack built from the base commits.
    if (this.run.input.plan.repro && this.run.levels.find((l) => l.level === 'L4')?.status !== 'not_run') {
      const base = await this.stackEnv('base');
      if (base.problem) {
        this.run.reproChecks.push(derived('R2:base:repro-journey-fails', undefined, 'docker build at base commits', false, base.problem));
      } else {
        const run = await this.stackRun('R2-base', this.l4cfg.profile, base.env, [{ name: 'repro', dir: this.reproDir }], true);
        const res = run.booted ? run.sets.repro : null;
        this.run.failedOnBase = res ? res.some((j) => !j.passed) : null;
        const seen = res?.flatMap((j) => j.failures).slice(0, 2).join('; ');
        this.run.reproChecks.push(
          derived(
            'R2:base:repro-journey-fails',
            undefined,
            'repro journey against the full stack at the base commits',
            this.run.failedOnBase === true,
            this.run.failedOnBase === true ? `fails on base as expected: ${seen}` : this.run.failedOnBase === false ? 'the journey passes on base, so it does not reproduce the bug' : `could not run on base (not credited as a reproduction): ${run.infra ?? run.detail}`,
            run.durationMs
          ),
        );
      }
    }
  }
}
