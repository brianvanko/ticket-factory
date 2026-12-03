import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { inWorkspace, type Context } from '../config.js';
import { parseRouteList } from '../profile/routes.js';
import { cloneAt, git } from '../util/git.js';
import { sha256 } from './cache.js';
import { StackSession, Workbench, buildImage, ensureFactoryImage, imageExists } from './docker.js';

/** Checks that run one repo at one commit outside a verification run: used by `discover` and `maintain`. */

export interface Probes {
  [name: string]: { service: string; sql: string };
}

export async function checkoutAt(ctx: Context, repo: string, sha: string, dir: string): Promise<string> {
  const checkout = join(dir, 'checkout');
  await cloneAt(ctx.serviceMap.repos[repo]!.path, sha, checkout);
  return checkout;
}

/** Runs the profile's routes command in the repo's toolchain container and returns the routes it prints. */
export async function routesAt(ctx: Context, repo: string, checkout: string, routesCommand: string, dir: string): Promise<{ routes?: string[]; problem?: string }> {
  const cfg = ctx.serviceMap.repos[repo]!;
  let image = ctx.config.verification.image;
  await ensureFactoryImage(image, ctx.paths.root, 'verify');
  if (cfg.toolchain) {
    image = `factory-toolchain-${cfg.toolchain}:${sha256(readFileSync(join(ctx.paths.root, 'docker', cfg.toolchain, 'Dockerfile'))).slice(0, 12)}`;
    await ensureFactoryImage(image, ctx.paths.root, cfg.toolchain);
  }
  const bench = new Workbench(image, checkout, ctx.config.agent.memory);
  try {
    const timeoutMs = ctx.config.verification.commandTimeoutMinutes * 60_000;
    if ((await bench.exec(cfg.commands.install, { timeoutMs })).code !== 0) return { problem: 'the install command failed, so the routes command could not run' };
    const run = await bench.exec(`(${routesCommand}) > /tmp/factory-routes.txt`, { timeoutMs });
    const out = join(dir, 'routes.txt');
    if (run.code !== 0 || !(await bench.copyOut('/tmp/factory-routes.txt', out))) return { problem: `the routes command failed (exit ${run.code})` };
    const routes = parseRouteList(readFileSync(out, 'utf8'));
    return routes.length === 0 ? { problem: 'the routes command printed no routes' } : { routes };
  } finally {
    await bench.stop();
  }
}

export interface JourneyRun {
  journeys?: { file: string; passed: boolean; failures: string[]; observed?: string[] }[];
  /** Set when the stack could not be built, booted or run; the journeys then say nothing about the app. */
  problem?: string;
}

/** Builds the stack image for the checkout, boots the repo's L3 profile, runs every journey in `journeysDir`, tears down. */
export async function journeysAt(ctx: Context, repo: string, checkout: string, journeysDir: string, dir: string, probes: Probes = {}): Promise<JourneyRun> {
  const cfg = ctx.serviceMap.repos[repo]!;
  const stack = cfg.stack;
  if (!stack) return { problem: `${repo} has no stack in the service map, so there is nothing to boot and no journeys to run` };
  if (!existsSync(journeysDir)) return { problem: `there is no journeys folder at ${journeysDir}` };
  const journeyImage = ctx.config.verification.journeyImage;
  await ensureFactoryImage(journeyImage, ctx.paths.root, 'journey');
  const tree = (await git(checkout, ['rev-parse', 'HEAD^{tree}'])).trim();
  const tag = `factory-stack-${repo}:${tree.slice(0, 12)}-${sha256(readFileSync(inWorkspace(ctx.paths, stack.dockerfile))).slice(0, 8)}`;
  if (!(await imageExists(tag))) {
    const built = await buildImage(tag, inWorkspace(ctx.paths, stack.dockerfile), checkout, join(dir, 'build.log'));
    if (built.code !== 0) return { problem: `the stack image for ${repo} did not build (see build.log)` };
  }
  const env: Record<string, string> = { [stack.imageEnv]: tag, JOURNEY_IMAGE: journeyImage };
  if (Object.keys(probes).length > 0) {
    const file = join(dir, 'probes.json');
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify(probes));
    env.PROBES_FILE_HOST = resolve(file);
  }
  const session = new StackSession(ctx.paths.stack, stack.l3.profile, env, join(dir, 'stack.log'), { dir: ctx.paths.workspace, stackDir: ctx.paths.workspaceStack });
  try {
    const up = await session.up(ctx.config.verification.stackBootTimeoutSeconds);
    if (!up.ok) return { problem: `the stack did not boot: ${up.detail}` };
    const ran = await session.journeys(resolve(journeysDir), join(dir, 'screenshots'));
    if (!ran) return { problem: 'the journey runner produced no result (see stack.log)' };
    return { journeys: ran.map((j) => ({ file: j.file, passed: j.passed, failures: j.failures, observed: j.observed })) };
  } finally {
    await session.down();
  }
}
