import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from '../config.js';
import { sha256 } from './cache.js';
import { ensureFactoryImage } from './docker.js';

/** The image a repo's checks run in: the shared Node image, or `docker/<toolchain>` when the repo names one. Built if missing. */
export async function toolchainImage(ctx: Pick<Context, 'config' | 'paths'>, toolchain: string | undefined, onStep: (line: string) => void = () => undefined): Promise<string> {
  let image = ctx.config.verification.image;
  await ensureFactoryImage(image, ctx.paths.root, 'verify');
  if (toolchain) {
    image = `factory-toolchain-${toolchain}:${sha256(readFileSync(join(ctx.paths.root, 'docker', toolchain, 'Dockerfile'))).slice(0, 12)}`;
    onStep(`building the ${toolchain} toolchain image if missing`);
    await ensureFactoryImage(image, ctx.paths.root, toolchain);
  }
  return image;
}
