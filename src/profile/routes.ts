/** Turns one printed route into a comparable shape: `GET /orders/{id}` and `/orders/:id` both become `* /orders/:`. */
export interface RouteKey {
  method: string;
  segments: string[];
}

const PARAM = /^(:[^/]+|\{[^}]+\}|\[[^\]]+\]|<[^>]+>)$/;

export function parseRoute(line: string): RouteKey | null {
  const text = line.trim();
  if (!text) return null;
  const m = text.match(/^([A-Za-z]+)\s+(\S+)$/);
  const method = m ? m[1]!.toUpperCase() : '*';
  const path = (m ? m[2]! : text).split(/[?#]/)[0]!;
  if (!path.startsWith('/')) return null;
  const segments = path.split('/').filter(Boolean).map((s) => (PARAM.test(s) ? ':' : s));
  return { method, segments };
}

/** A route in the app is covered by a documented route when methods agree (or either has none) and every segment matches; a parameter matches any value. */
export function covers(documented: RouteKey, actual: RouteKey): boolean {
  if (documented.method !== '*' && actual.method !== '*' && documented.method !== actual.method) return false;
  if (documented.segments.length !== actual.segments.length) return false;
  return documented.segments.every((s, i) => s === ':' || actual.segments[i] === ':' || s === actual.segments[i]);
}

/** Routes the app has that no feature file and no unmapped line names. */
export function uncoveredRoutes(appRoutes: string[], featureRoutes: string[], unmapped: string[]): string[] {
  const known = [...featureRoutes, ...unmapped].map(parseRoute).filter((r): r is RouteKey => r !== null);
  return appRoutes.filter((line) => {
    const route = parseRoute(line);
    return route !== null && !known.some((k) => covers(k, route));
  });
}

/** Documented routes the app no longer has: a feature file that points at nothing. */
export function staleRoutes(appRoutes: string[], featureRoutes: string[]): string[] {
  const actual = appRoutes.map(parseRoute).filter((r): r is RouteKey => r !== null);
  return featureRoutes.filter((line) => {
    const route = parseRoute(line);
    return route !== null && !actual.some((a) => covers(route, a));
  });
}

/** Reads a routes_command's output: one route per line, or a JSON list of strings. */
export function parseRouteList(output: string): string[] {
  const text = output.trim();
  if (text.startsWith('[')) {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed) || parsed.some((r) => typeof r !== 'string')) throw new Error('routes_command printed a JSON value that is not a list of strings');
    return parsed as string[];
  }
  return text.split('\n').map((l) => l.trim()).filter(Boolean);
}
