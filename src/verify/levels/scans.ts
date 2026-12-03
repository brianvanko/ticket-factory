import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { scanDocFacts } from '../../primitives/factcheck.js';
import { buildRecap } from '../../primitives/recap.js';
import { routeFlags } from '../../profile/coverage.js';
import { loadProfile } from '../../profile/load.js';
import { parseRouteList } from '../../profile/routes.js';
import { ADVISORY, type Side } from '../check-runner.js';
import { scanFakeGreen } from '../fake-green.js';
import { type PlaneRun } from './context.js';

/** Reads of the change that are not levels: fake-green, documentation facts, primitives and route coverage. They only add flags. */
export async function scanChange(run: PlaneRun): Promise<void> {
  const { changed, flags, recaps } = run;
  const { paths } = run.ctx;
  const checkRunner = run.runner;
  for (const r of changed) flags.push(...(await scanFakeGreen(r.dirs.cand, r.name, r.baseSha, r.headSha, r.cfg.testGlobs)));
  // A document under docs/primitives, docs/adr or docs/architecture*.md: every path, line, route, function and link it names must exist.
  for (const r of changed) flags.push(...(await scanDocFacts(r.dirs.cand, r.name, r.baseSha, r.headSha)));
  // Which primitives of the repo's map the change touches. A map that names files that are not there is flagged.
  for (const r of changed) {
    const recap = await buildRecap(r.dirs.base, r.dirs.cand, r.name, r.baseSha, r.headSha).catch(() => null);
    if (!recap) continue;
    recaps.push(recap);
    for (const detail of recap.mapProblems.slice(0, 10)) flags.push({ kind: 'primitive-map-invalid', repo: r.name, file: 'docs/primitives/primitives.yaml', detail });
  }

  // Route coverage: a repo with a verification profile and a routes command must not gain or lose a route
  // without its feature map saying so. Repos without a profile are not checked.
  for (const r of changed) {
    if (!existsSync(join(paths.profiles, r.name, 'profile.yaml'))) continue;
    let loaded;
    try {
      loaded = loadProfile(paths.workspace, r.name);
    } catch (err) {
      flags.push({ kind: 'profile-invalid', repo: r.name, detail: String((err as Error).message).split('\n').slice(0, 4).join(' ') });
      continue;
    }
    const routes = loaded.profile.routesCommand;
    if (!routes) continue;
    const read = async (side: Side): Promise<string[] | null> => {
      const id = `routes:${r.name}:${side}`;
      const { value: v } = await checkRunner.check({ id, repo: r, side, command: `(${routes}) > /tmp/factory-routes.txt`, run: { collect: '/tmp/factory-routes.txt' }, on: ADVISORY });
      await r.benches[side].stop();
      if (v.exitCode !== 0 || v.collected === null) return null;
      try {
        return parseRouteList(v.collected);
      } catch {
        return null;
      }
    };
    const [baseRoutes, candRoutes] = [await read('base'), await read('cand')];
    if (!candRoutes || !baseRoutes) {
      flags.push({ kind: 'routes-unreadable', repo: r.name, detail: 'the routes command did not produce a route list on the base or candidate commits, so route coverage was not checked' });
      continue;
    }
    flags.push(...routeFlags(r.name, baseRoutes, candRoutes, loaded.features.flatMap((f) => f.routes), loaded.unmapped));
  }
}
