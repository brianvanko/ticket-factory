import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from './config.js';
import { loadProfile } from './profile/load.js';
import { staleRoutes, uncoveredRoutes } from './profile/routes.js';
import { revParse } from './util/git.js';
import { checkoutAt, journeysAt, routesAt, type Probes } from './verify/standalone.js';

export type MaintainOutcome = 'clean' | 'changed' | 'blocked';

export interface MaintainResult {
  repo: string;
  sha: string;
  outcome: MaintainOutcome;
  dir: string;
  /** Routes the app has that no feature or unmapped line names (new since the profile was written). */
  newRoutes: string[];
  /** Routes a feature names that the app no longer has. */
  goneRoutes: string[];
  journeys: { file: string; passed: boolean; failures: string[]; observed: string[] }[];
  /** Why nothing could be concluded, when it is blocked for that reason. */
  blockedBecause?: string;
  /** Draft tickets for journeys that fail on the default branch. Written to `tickets/`, never sent anywhere. */
  tickets: string[];
}

/**
 * Re-checks one repo's verification profile against its current default branch, with the plane's own commands:
 * the routes command and every journey. Triage is by what the evidence can show:
 *  - a route the profile does not know (new) or a feature route that is gone: the profile is out of date -> "changed",
 *    with a proposed `unmapped.txt`. A person merges profile changes; this never edits a profile.
 *  - a journey that fails: either the app broke or the journey is wrong, and only reading the code decides which.
 *    It becomes a draft ticket and the outcome is "blocked". It is never "fixed" by editing the journey.
 *  - the stack or routes command cannot run: "blocked", with the reason.
 * Nothing is installed or sent; everything is written under the output folder.
 */
export async function maintain(ctx: Context, repo: string, outDir?: string): Promise<MaintainResult> {
  const cfg = ctx.serviceMap.repos[repo];
  if (!cfg) throw new Error(`unknown repo: ${repo}`);
  const sha = await revParse(cfg.path, `refs/heads/${cfg.defaultBranch}`);
  if (!sha) throw new Error(`${repo}: branch ${cfg.defaultBranch} not found`);
  const dir = outDir ?? join(ctx.paths.state, 'maintain', repo, new Date().toISOString().replace(/[:.]/g, '-'));
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const r: MaintainResult = { repo, sha, outcome: 'clean', dir, newRoutes: [], goneRoutes: [], journeys: [], tickets: [] };
  const done = (): MaintainResult => {
    writeFileSync(join(dir, 'maintain.md'), report(r));
    writeFileSync(join(dir, 'result.json'), JSON.stringify(r, null, 2));
    return r;
  };
  const block = (why: string): MaintainResult => {
    r.outcome = 'blocked';
    r.blockedBecause = why;
    return done();
  };

  let loaded;
  try {
    loaded = loadProfile(ctx.paths.workspace, repo);
  } catch (err) {
    return block(String((err as Error).message).split('\n').slice(0, 4).join(' '));
  }
  const checkout = await checkoutAt(ctx, repo, sha, dir);

  if (loaded.profile.routesCommand) {
    const read = await routesAt(ctx, repo, checkout, loaded.profile.routesCommand, dir);
    if (!read.routes) return block(`routes: ${read.problem}`);
    const featureRoutes = loaded.features.flatMap((f) => f.routes);
    r.newRoutes = uncoveredRoutes(read.routes, featureRoutes, loaded.unmapped);
    r.goneRoutes = staleRoutes(read.routes, featureRoutes);
    if (r.newRoutes.length > 0) {
      const file = join(ctx.paths.profiles, repo, 'unmapped.txt');
      const old = existsSync(file) ? readFileSync(file, 'utf8').trimEnd() : '';
      mkdirSync(join(dir, 'proposed'), { recursive: true });
      writeFileSync(join(dir, 'proposed', 'unmapped.txt'), `${old}\n${r.newRoutes.map((n) => `${n} # new route found by maintain on ${sha.slice(0, 8)}; needs a journey or a reason`).join('\n')}\n`);
    }
  }

  if (!cfg.stack) return block(`${repo} has no stack in the service map, so there are no journeys to re-run`);
  const stack = cfg.stack;
  const journeysDir = join(ctx.paths.journeys, stack.l3.journeys);
  const probes: Probes = Object.fromEntries(Object.entries(loaded.profile.probes).map(([n, p]) => [n, { service: p.service, sql: p.sql }]));
  const ran = await journeysAt(ctx, repo, checkout, journeysDir, dir, probes);
  if (!ran.journeys) return block(ran.problem ?? 'the journeys did not run');
  r.journeys = ran.journeys.map((j) => ({ file: j.file, passed: j.passed, failures: j.failures, observed: j.observed ?? [] }));

  const failed = r.journeys.filter((j) => !j.passed);
  if (failed.length > 0) {
    mkdirSync(join(dir, 'tickets'), { recursive: true });
    failed.forEach((j, i) => {
      const id = `MAINT-${i + 1}`;
      const ticket = {
        id,
        title: `Journey ${j.file} fails on ${cfg.defaultBranch} of ${repo}`,
        description: [
          `Found by \`factory maintain ${repo}\` at ${sha}.`,
          '',
          `The journey \`${stack.l3.journeys}/${j.file}\` fails against the synthetic stack on the default branch:`,
          ...j.failures.map((f) => `- ${f}`),
          '',
          'Either the application broke or the journey no longer matches it. Read the code to decide which: fix the application, or change the journey in a reviewed profile change. Do not weaken the journey to make it pass.',
        ].join('\n'),
        kind: 'bug',
        labels: ['maintain'],
      };
      writeFileSync(join(dir, 'tickets', `${id}.json`), JSON.stringify(ticket, null, 2));
      r.tickets.push(id);
    });
    r.outcome = 'blocked';
    r.blockedBecause = `${failed.length} journey(s) fail on ${cfg.defaultBranch}; see the draft tickets`;
  } else if (r.newRoutes.length > 0 || r.goneRoutes.length > 0) r.outcome = 'changed';
  return done();
}

function report(r: MaintainResult): string {
  const lines = [`# Maintain: ${r.repo} at ${r.sha.slice(0, 12)}`, '', `Outcome: **${r.outcome}**${r.blockedBecause ? ` (${r.blockedBecause})` : ''}`, ''];
  if (r.journeys.length) lines.push(`Journeys: ${r.journeys.filter((j) => j.passed).length} of ${r.journeys.length} pass.`, ...r.journeys.filter((j) => !j.passed).map((j) => `- FAIL ${j.file}: ${j.failures.join('; ')}`), '');
  const seen = [...new Set(r.journeys.flatMap((j) => j.observed))];
  if (seen.length) lines.push('Seen in the browser during passing or failing journeys (not judged):', ...seen.slice(0, 10).map((s) => `- ${s}`), '');
  if (r.newRoutes.length) lines.push(`New routes with no feature and no unmapped line (${r.newRoutes.length}); proposed \`proposed/unmapped.txt\` lists them:`, ...r.newRoutes.slice(0, 30).map((n) => `- ${n}`), '');
  if (r.goneRoutes.length) lines.push(`Feature routes the app no longer has (${r.goneRoutes.length}); edit the feature files:`, ...r.goneRoutes.map((n) => `- ${n}`), '');
  if (r.tickets.length) lines.push(`Draft tickets (not sent): ${r.tickets.join(', ')} in \`tickets/\`.`, '');
  lines.push('Nothing was changed in the repo or the profile. A person reviews proposed profile changes.');
  return lines.join('\n');
}
