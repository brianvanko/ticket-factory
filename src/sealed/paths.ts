import { existsSync, readdirSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { Context } from '../config.js';

/**
 * Where sealed cases live and where drafted ones wait.
 *
 * A sealed case is live when it sits in the repo's sealed folder (`liveSealedDir`). A drafted case sits in the quarantine folder
 * (`proposedDir`), which is a sibling of the live folders and never one of them. The plane lists only the top-level `.json` files of
 * the live folder, so nothing under the quarantine can run, count or appear in a report. Only `factory sealed approve` moves a file
 * from one to the other. No coding agent reads either folder: the sandbox mounts only its own workspace.
 */

/** A repo name that is safe to use as a folder name. The service map's names already are; this guards a hand-made call. */
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

type Where = Pick<Context, 'serviceMap' | 'paths'>;

export function liveSealedDir(ctx: Where, repo: string): string {
  const l4 = ctx.serviceMap.repos[repo]?.stack?.l4;
  return l4?.sealed ? join(ctx.paths.workspace, 'sealed', l4.sealed) : ctx.paths.sealed;
}

export function proposedDir(ctx: Where, repo: string): string {
  if (!ctx.serviceMap.repos[repo]) throw new Error(`unknown repo: ${repo}`);
  if (!SAFE_NAME.test(repo)) throw new Error(`"${repo}" is not a safe folder name`);
  return join(ctx.paths.sealedProposed, repo);
}

/** The top-level `.json` files of a live sealed folder, which is exactly what the plane runs. `null` when the folder is missing. */
export function liveCaseFiles(dir: string): string[] | null {
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : null;
}

const inside = (parent: string, child: string): boolean => {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

/**
 * Throws if the live folder for `repo` is, or lies inside, the quarantine, or the other way round. This can only happen through the
 * `FACTORY_SEALED_DIR` override, and it would let a draft run as a live case, so drafting and approving refuse to work then.
 */
export function assertQuarantineApart(ctx: Where, repo: string): void {
  const live = liveSealedDir(ctx, repo);
  const quarantine = ctx.paths.sealedProposed;
  if (inside(quarantine, live) || inside(live, quarantine)) {
    throw new Error(`the live sealed folder (${live}) and the quarantine (${quarantine}) overlap, so drafts could run as live cases. Change FACTORY_SEALED_DIR.`);
  }
}
