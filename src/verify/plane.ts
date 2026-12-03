import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from '../config.js';
import { CheckCache } from './cache.js';
import { CheckRunner } from './check-runner.js';
import { ensureFactoryImage, imageExists } from './docker.js';
import type { EvidenceManifest } from './evidence.js';
import { InfraState } from './infra-state.js';
import { repoRowProblems } from './request.js';
import { sweepStacks } from './sweep.js';
import { advisoryChecks } from './levels/advisory.js';
import { assembleManifest } from './levels/assemble.js';
import { contractsLevel } from './levels/contracts.js';
import { PlaneRun } from './levels/context.js';
import { ownerChecks } from './levels/extras.js';
import { changeFacts } from './levels/facts.js';
import { newTests } from './levels/newtests.js';
import { materialiseRepos } from './levels/repos.js';
import { reproFromTests } from './levels/repro.js';
import { scanChange } from './levels/scans.js';
import { Stack } from './levels/stack.js';
import { staticLevel } from './levels/static.js';
import { unitLevel } from './levels/unit.js';
import type { Verifier, VerifyInput } from './verifier.js';

export interface PlaneOptions {
  /** Reuse results for identical tree content. On by default. */
  useCache?: boolean;
  /** Called with a short line as each step starts, for progress output. */
  onProgress?: (line: string) => void;
}

/** A stack older than this was left by a run that no longer exists. A verification takes minutes. */
const STALE_STACK_MS = 6 * 60 * 60 * 1000;

/**
 * The verification plane, run locally in Docker. It is handed commits and
 * runs everything itself: static checks, unit tests, contract checks, a
 * partial stack and the full stack. It never reads an agent's report.
 *
 * `verify()` only sequences. Each level lives in its own module under `levels/`, and what the levels share is the `PlaneRun`.
 * Running a command in a repo's container, and what a failure of it means, is the check runner (`check-runner.ts`).
 *
 * `verification/verify.yml` calls the same code on a CI runner.
 */
export class DockerPlane implements Verifier {
  private readonly cache: CheckCache;
  private readonly progress: (line: string) => void;

  constructor(
    private readonly ctx: Context,
    private readonly source: (repo: string) => string,
    opts: PlaneOptions = {},
  ) {
    this.cache = new CheckCache(join(ctx.paths.cache, 'checks'), opts.useCache ?? true);
    this.progress = opts.onProgress ?? (() => {});
  }

  async verify(input: VerifyInput): Promise<EvidenceManifest> {
    const startedAt = new Date().toISOString();
    const { config, serviceMap, paths } = this.ctx;
    const logs = join(input.outDir, 'logs');
    const work = join(input.outDir, 'work');
    mkdirSync(logs, { recursive: true });
    // A killed run never tears its stack down. Anything this old cannot belong to a run that is still going.
    const swept = await sweepStacks(STALE_STACK_MS).catch(() => [] as string[]);
    if (swept.length > 0) this.progress(`removed ${swept.length} stack(s) left running by an earlier run that was killed`);
    const image = config.verification.image;
    if (!(await imageExists(image))) this.progress(`building ${image}`);
    await ensureFactoryImage(image, paths.root, 'verify', join(logs, 'verify-image.log'));

    // The request is checked here too, not only where it is built: a caller that skips `verifyInputFrom` must not get evidence
    // that lists commits this run never looked at.
    const bad = repoRowProblems(Object.keys(serviceMap.repos), input.plan.repos.map((r) => r.name), input.repos, input.pinned);
    if (bad.length > 0) throw new Error(`the verification request is inconsistent: ${bad.join('; ')}`);

    const repos = await materialiseRepos(this.ctx, input, this.source, { work, logs }, image, this.progress);
    const timeoutMs = config.verification.commandTimeoutMinutes * 60_000;
    const runner = new CheckRunner({ cache: this.cache, logs, work, timeoutMs, progress: this.progress });
    // What this run learns about Docker and the registry is shared by the check runner and the stack levels: once a Docker-wide fault
    // survived its retries, later work that needs Docker is not tried again.
    const run = new PlaneRun(this.ctx, input, repos, runner, new InfraState(), this.progress, this.cache, logs, work);
    const stack = new Stack(run);

    try {
      await scanChange(run);
      await staticLevel(run);
      const unitsPassed = await unitLevel(run);
      await advisoryChecks(run, unitsPassed);
      await reproFromTests(run, unitsPassed);
      await newTests(run, unitsPassed);
      await contractsLevel(run);
      // Repo checks are done. Free the containers before images are built and the stack boots.
      await run.stopBenches();
      await ownerChecks(run);
      stack.prepare();
      await stack.l3();
      await stack.l4();
      await stack.reproOnBase();
      await changeFacts(run, unitsPassed);
    } finally {
      await stack.dropImages();
      await run.stopBenches();
      rmSync(work, { recursive: true, force: true });
    }

    return assembleManifest(run, startedAt);
  }
}
