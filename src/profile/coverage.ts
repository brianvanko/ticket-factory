import type { Flag } from '../verify/evidence.js';
import { parseRoute, staleRoutes, uncoveredRoutes } from './routes.js';

/**
 * Flags from comparing the app's routes before and after a change against its feature map.
 * - A route the change adds that no feature file or unmapped line names.
 * - A feature file route that the candidate no longer serves.
 * Routes that were already uncovered on the base are not blamed on this change: that is a gap in the map,
 * which `factory maintain` reports, not a reason to flag every ticket.
 */
export function routeFlags(repo: string, baseRoutes: string[], candRoutes: string[], featureRoutes: string[], unmapped: string[]): Flag[] {
  const key = (line: string): string => {
    const r = parseRoute(line);
    return r ? `${r.method} /${r.segments.join('/')}` : line;
  };
  const had = new Set(baseRoutes.map(key));
  const added = candRoutes.filter((r) => !had.has(key(r)));
  const flags: Flag[] = uncoveredRoutes(added, featureRoutes, unmapped).map((route) => ({
    kind: 'route-without-journey',
    repo,
    detail: `the change adds ${route}, which no feature file or unmapped line names; add a feature entry with a journey, or an unmapped line with a reason`,
  }));
  const stillStale = new Set(staleRoutes(baseRoutes, featureRoutes));
  for (const route of staleRoutes(candRoutes, featureRoutes)) {
    if (stillStale.has(route)) continue;
    flags.push({ kind: 'feature-route-removed', repo, detail: `the feature map documents ${route}, which the change no longer serves; update the feature file` });
  }
  return flags;
}
