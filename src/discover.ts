import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { AgentRunner } from './agents/runner.js';
import type { Context } from './config.js';
import { loadProfile } from './profile/load.js';
import { staleRoutes, uncoveredRoutes } from './profile/routes.js';
import { revParse } from './util/git.js';
import { checkoutAt, journeysAt, routesAt, type Probes } from './verify/standalone.js';

const ProposalSchema = z.object({ files: z.record(z.string()), unsure: z.array(z.string()).default([]) });

const ALLOWED = [/^profile\.yaml$/, /^features\/[a-z0-9-]+\.yaml$/, /^unmapped\.txt$/, /^journeys\/[A-Za-z0-9._-]+\.json$/];
const MAX_FILES = 60;
const MAX_BYTES = 100_000;

export interface DiscoverResult {
  accepted: boolean;
  dir: string;
  problems: string[];
  unsure: string[];
  costUsd: number;
  routes?: number;
  /** The proposed journeys, run on the base commit in the real stack. Absent if they could not be run. */
  journeys?: { file: string; passed: boolean; failures: string[] }[];
}

/**
 * Asks an agent to propose a verification profile for one repo, then checks the proposal itself. The agent's output
 * is untrusted: only a fixed set of file names is accepted, and its route lists are compared with the routes the
 * app really prints, on the real commit, in the verification container. Nothing is installed into
 * verification/profiles: a person reviews the folder and copies it in.
 */
export async function discover(ctx: Context, runner: AgentRunner, repoName: string, outDir?: string): Promise<DiscoverResult> {
  const cfg = ctx.serviceMap.repos[repoName];
  if (!cfg) throw new Error(`unknown repo: ${repoName}`);
  const sha = await revParse(cfg.path, `refs/heads/${cfg.defaultBranch}`);
  if (!sha) throw new Error(`${repoName}: branch ${cfg.defaultBranch} not found`);
  const dir = outDir ?? join(ctx.paths.state, 'discover', repoName);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });

  const known = `The repo's name is \`${repoName}\`; use exactly that as \`repo:\` in profile.yaml. Toolchain: ${cfg.toolchain ?? 'node'}. Install: \`${cfg.commands.install}\`. Unit tests: \`${cfg.commands.l1}\`.`;
  const { proposal, receipt } = await runner.discover({ repo: { name: repoName, source: cfg.path, sha }, model: ctx.config.models.investigator, known, maxCostUsd: ctx.config.budgets.perTicketUsd });
  const result: DiscoverResult = { accepted: false, dir, problems: [], unsure: [], costUsd: receipt.costUsd };
  const parsed = ProposalSchema.safeParse(proposal);
  if (!parsed.success) {
    result.problems.push(receipt.ok ? 'the agent wrote no usable proposal.json' : `the agent run failed: ${receipt.error ?? 'unknown'}`);
    return finish(result);
  }
  result.unsure = parsed.data.unsure;
  const files = Object.entries(parsed.data.files);
  if (files.length > MAX_FILES) result.problems.push(`proposal has ${files.length} files, more than ${MAX_FILES}`);
  for (const [path, content] of files) {
    if (!ALLOWED.some((re) => re.test(path))) result.problems.push(`file not allowed in a proposal: ${path}`);
    else if (content.length > MAX_BYTES) result.problems.push(`${path} is larger than ${MAX_BYTES} bytes`);
  }
  if (result.problems.length > 0) return finish(result);

  // Stage it exactly where the plane reads profiles from, in a scratch root, and load it with the real loader.
  const root = join(dir, 'root');
  const profileDir = join(root, 'verification', 'profiles', repoName);
  for (const [path, content] of files) {
    const target = join(profileDir, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  mkdirSync(join(dir, 'proposal'), { recursive: true });
  for (const [path, content] of files) {
    mkdirSync(dirname(join(dir, 'proposal', path)), { recursive: true });
    writeFileSync(join(dir, 'proposal', path), content);
  }
  let loaded;
  try {
    loaded = loadProfile(root, repoName);
  } catch (err) {
    result.problems.push(String((err as Error).message));
    return finish(result);
  }
  for (const path of Object.keys(parsed.data.files).filter((p) => p.startsWith('journeys/'))) {
    try {
      const j = JSON.parse(parsed.data.files[path]!) as { steps?: unknown[] };
      if (!Array.isArray(j.steps) || j.steps.length === 0) result.problems.push(`${path} has no steps`);
    } catch {
      result.problems.push(`${path} is not valid JSON`);
    }
  }
  const checkout = await checkoutAt(ctx, repoName, sha, dir);
  if (!loaded.profile.routesCommand) result.problems.push('the profile has no routesCommand, so its route lists cannot be checked');
  else {
    const read = await routesAt(ctx, repoName, checkout, loaded.profile.routesCommand, dir);
    if (read.problem || !read.routes) result.problems.push(read.problem ?? 'no routes');
    else {
      result.routes = read.routes.length;
      const featureRoutes = loaded.features.flatMap((f) => f.routes);
      for (const r of staleRoutes(read.routes, featureRoutes)) result.problems.push(`a feature names a route the app does not have: ${r}`);
      for (const r of uncoveredRoutes(read.routes, featureRoutes, loaded.unmapped)) result.problems.push(`the app has a route no feature or unmapped line names: ${r}`);
    }
  }
  // The routes check proves the lists. Only running the journeys proves the journeys: boot the stack on the base
  // commit and run every proposed journey. A journey that fails here is a mistake in the proposal, since the base
  // is the code as it stands.
  if (result.problems.length === 0) {
    const probes: Probes = Object.fromEntries(Object.entries(loaded.profile.probes).map(([n, p]) => [n, { service: p.service, sql: p.sql }]));
    const ran = await journeysAt(ctx, repoName, checkout, join(dir, 'proposal', 'journeys'), dir, probes);
    if (ran.problem || !ran.journeys) result.problems.push(ran.problem ?? 'no journey result');
    else {
      result.journeys = ran.journeys.map((j) => ({ file: j.file, passed: j.passed, failures: j.failures }));
      for (const j of ran.journeys.filter((x) => !x.passed)) result.problems.push(`journey ${j.file} fails on the base commit: ${j.failures.slice(0, 2).join('; ')}`);
    }
  }
  result.accepted = result.problems.length === 0;
  return finish(result);
}

function finish(result: DiscoverResult): DiscoverResult {
  writeFileSync(join(result.dir, 'result.json'), JSON.stringify(result, null, 2));
  return result;
}
