import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from '../../config.js';
import { cloneAt, git } from '../../util/git.js';
import { sha256 } from '../cache.js';
import { ensureFactoryImage, imageExists, Workbench } from '../docker.js';
import type { VerifyInput } from '../verifier.js';
import type { Repo } from './context.js';

/**
 * Every service in the workspace's map is materialised: the changed ones at their base and candidate commits, the rest at their
 * pinned base. A repo that names its own toolchain image (docker/<name>/Dockerfile, for example Python) gets an image whose tag follows
 * the Dockerfile's content, so a change to it rebuilds the image and never reuses an old result.
 */
export async function materialiseRepos(
  ctx: Context,
  input: VerifyInput,
  source: (repo: string) => string,
  dirs: { work: string; logs: string },
  image: string,
  progress: (line: string) => void,
): Promise<Record<string, Repo>> {
  const { config, serviceMap, paths } = ctx;
  const { work, logs } = dirs;
  // Every service in the map is materialised: changed ones at base and candidate, the rest at their pinned base.
  const repos: Record<string, Repo> = {};
  for (const [name, cfg] of Object.entries(serviceMap.repos)) {
    const change = input.repos.find((r) => r.name === name);
    const baseSha = change?.baseSha ?? input.pinned[name];
    if (!baseSha) throw new Error(`no pinned commit for ${name}`);
    const headSha = change?.headSha ?? baseSha;
    const base = join(work, 'base', name);
    await cloneAt(source(name), baseSha, base);
    let cand = base;
    if (change) {
      cand = join(work, 'cand', name);
      await cloneAt(source(name), headSha, cand);
    }
    const tree = async (dir: string): Promise<string> => (await git(dir, ['rev-parse', 'HEAD^{tree}'])).trim();
    // A repo may name its own toolchain image (docker/<name>/Dockerfile), for example Python. The tag follows
    // the Dockerfile's content, so a change to it rebuilds the image and never reuses an old result.
    let repoImage = image;
    if (cfg.toolchain) {
      repoImage = `factory-toolchain-${cfg.toolchain}:${sha256(readFileSync(join(paths.root, 'docker', cfg.toolchain, 'Dockerfile'))).slice(0, 12)}`;
      if (!(await imageExists(repoImage))) progress(`building ${repoImage}`);
      await ensureFactoryImage(repoImage, paths.root, cfg.toolchain, join(logs, `toolchain-${cfg.toolchain}.log`));
    }
    repos[name] = {
      name,
      cfg,
      changed: Boolean(change),
      baseSha,
      headSha,
      dirs: { base, cand },
      trees: { base: await tree(base), cand: await tree(cand) },
      image: repoImage,
      benches: { base: new Workbench(repoImage, base, config.agent.memory), cand: new Workbench(repoImage, cand, config.agent.memory) },
      installs: {},
    };
  }
  return repos;
}
