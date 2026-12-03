import { runOsv, type FoundAdvisory, type OsvRunner } from './osv.js';
import type { OneScan } from './bump.js';
import type { Advisory } from './scan.js';
import { targetLabel } from './targets.js';

/** The ids an advisory goes by, uppercase, so GHSA, CVE and PYSEC names can be matched whichever source used which. */
const idsOf = (a: Advisory): Set<string> => new Set([a.id, ...(a.aliases ?? [])].map((x) => x.toUpperCase()));

const same = (a: Advisory, b: Advisory): boolean => {
  if (a.package.toLowerCase() !== b.package.toLowerCase()) return false;
  const ids = idsOf(a);
  for (const x of idsOf(b)) if (ids.has(x)) return true;
  return false;
};

const normFolder = (p: string): string => (p === '' || p === './' ? '.' : p.replace(/^\.\//, '').replace(/\/+$/, ''));

/** A source's findings added to a list: one already there under another name is the same advisory, now found by one more source. */
function addFrom(into: Advisory[], found: Advisory[], source: string): Advisory[] {
  const out = into.map((a) => ({ ...a }));
  for (const f of found) {
    const hit = out.find((a) => same(a, f));
    if (hit) {
      hit.foundBy = [...new Set([...(hit.foundBy ?? []), source])];
      hit.aliases = [...new Set([...(hit.aliases ?? []), ...(f.aliases ?? []), f.id])];
      if (!hit.fixedIn && f.fixedIn) hit.fixedIn = f.fixedIn;
      if ((hit.severity === 'unknown' || hit.severity === '') && f.severity) hit.severity = f.severity;
    } else {
      const { folder: _folder, ...rest } = f as FoundAdvisory;
      out.push({ ...rest, foundBy: [source] });
    }
  }
  return out;
}

export interface Extra {
  /** `osv` or `github`. */
  source: string;
  advisories: FoundAdvisory[];
}

/**
 * The native scan with other sources' findings merged in. An advisory several sources found is listed once with all its sources;
 * one only a second source knows is listed with only that source. A finding whose folder is no scan target gets a target of its own
 * so it is not lost. The native advisories are marked `audit` so a reader can tell which is which.
 */
export function mergeSources(one: OneScan, extras: Extra[], notes: string[], tagTargets?: boolean): OneScan & { notes: string[] } {
  const targets: NonNullable<OneScan['targets']> = (one.targets ?? []).map((t) => ({ ...t, advisories: t.advisories.map((a): Advisory => ({ ...a, foundBy: ['audit'] })) }));
  const many = tagTargets ?? targets.length > 1;
  for (const extra of extras) {
    const byFolder = new Map<string, FoundAdvisory[]>();
    for (const f of extra.advisories) byFolder.set(normFolder(f.folder), [...(byFolder.get(normFolder(f.folder)) ?? []), f]);
    for (const [folder, found] of byFolder) {
      const t = targets.find((x) => !x.unsupported && normFolder(x.path) === folder);
      if (t) {
        const label = targetLabel(t);
        t.advisories = addFrom(t.advisories, many ? found.map((f) => ({ ...f, target: label })) : found, extra.source);
      } else {
        const label = `${folder} (${extra.source})`;
        const existing = targets.find((x) => x.path === folder && x.ecosystem === extra.source);
        if (existing) existing.advisories = addFrom(existing.advisories, found.map((f) => ({ ...f, target: label })), extra.source);
        else targets.push({ path: folder, ecosystem: extra.source, advisories: addFrom([], found.map((f) => ({ ...f, target: label })), extra.source) });
      }
    }
  }
  const usable = targets.filter((t) => !t.unsupported);
  return {
    ...one,
    ...(usable.length > 0 ? { advisories: usable.flatMap((t) => t.advisories) } : {}),
    targets,
    notes,
  };
}

/** Adds OSV-Scanner's findings to a native scan of the same checkout. A failed OSV run adds a note and leaves the native result as it was. */
export async function withOsv(one: OneScan, dir: string, runner?: OsvRunner): Promise<OneScan & { notes: string[] }> {
  const r = await runOsv(dir, runner);
  return mergeSources(one, r.advisories ? [{ source: 'osv', advisories: r.advisories }] : [], r.note ? [r.note] : []);
}
