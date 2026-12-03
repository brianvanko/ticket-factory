import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { git } from '../util/git.js';
import type { CodeHost, PushOptions } from './codehost.js';
import { stagePatch } from './push.js';

/**
 * A local, per-workspace holding area for candidate commits. A candidate is built here and verified here; it reaches the real
 * code host only after the gate has passed (`CodeHost.pushBranch`, which rebuilds the identical commit). So a repo's own CI,
 * webhooks and branch listeners never see code nobody has verified.
 *
 * Each repo has a bare repository under `<state>/staging/<repo>.git` holding a mirror of the real repo's branches
 * (`refs/mirror/*`, refreshed by `prepare`) and the candidates (`refs/staging/<sha>`).
 */
export class Staging {
  constructor(
    private readonly stateDir: string,
    private readonly codehost: Pick<CodeHost, 'source'>,
  ) {}

  private dir(repo: string): string {
    return join(this.stateDir, 'staging', `${repo}.git`);
  }

  /**
   * Where to clone `repo` from when verifying or showing a candidate: the staging repo once it exists, else the real source
   * (before anything was staged there is no candidate to find).
   */
  source(repo: string): string {
    return existsSync(join(this.dir(repo), 'HEAD')) ? this.dir(repo) : this.codehost.source(repo);
  }

  /** Creates the staging repo and refreshes its mirror of the real repo, so every base commit it will be asked for is present. */
  async prepare(repo: string): Promise<void> {
    const dir = this.dir(repo);
    if (!existsSync(join(dir, 'HEAD'))) {
      mkdirSync(dir, { recursive: true });
      await git(dir, ['init', '-q', '--bare']);
    }
    await git(dir, ['fetch', '-q', '--no-tags', '--force', this.codehost.source(repo), '+refs/heads/*:refs/mirror/*']);
  }

  /** Where the already-verified commit `sha` of `repo` can be fetched from, for `PushOptions.staged`. */
  staged(repo: string, sha: string): { source: string; sha: string } {
    return { source: this.dir(repo), sha };
  }

  /** The patch from `base` to `head`, read from the staging repo (both commits are in it once `prepare` has run). */
  async diff(repo: string, base: string, head: string): Promise<string> {
    return git(this.dir(repo), ['diff', '--binary', '--no-color', base, head]);
  }

  /** Builds the candidate commit in staging and returns its SHA. */
  async stage(opts: Pick<PushOptions, 'repo' | 'baseSha' | 'patch' | 'message' | 'date'>): Promise<string> {
    await this.prepare(opts.repo);
    return stagePatch(this.codehost.source(opts.repo), this.dir(opts.repo), opts);
  }
}
