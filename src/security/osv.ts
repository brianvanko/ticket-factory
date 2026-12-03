import { dirname } from 'node:path';
import { planeEnv } from '../verify/env.js';
import { run, type ExecResult } from '../util/exec.js';
import type { Advisory } from './scan.js';

/**
 * OSV-Scanner (Google, open source, no account) as a second opinion in `factory scan`. It reads the lock files and manifests in a
 * checkout and asks osv.dev, so it needs no install and covers many ecosystems with one tool. It never replaces the native scanners
 * (`npm audit`, `pip-audit`, `govulncheck`) in the bump gate unless a repo opts in (`scan.osv`); elsewhere it adds visibility, and an
 * advisory only OSV knows becomes a ticket in the vulnerability trigger.
 */
// A released tag from the official releases (github.com/google/osv-scanner/releases), checked to exist in the registry. Not `latest`:
// the scanner's output decides whether a security bump passes, so it must not change under us. The config setting security.osv.image
// replaces it; a test keeps the two defaults equal.
export const OSV_IMAGE = 'ghcr.io/google/osv-scanner:v2.7.1';

let image = OSV_IMAGE;
/** Sets the image a scan uses (the workspace's setting). Nothing or an empty string means the pinned default. */
export function useOsvImage(name?: string): void {
  image = name && name.trim() !== '' ? name.trim() : OSV_IMAGE;
}

/** The `docker run` arguments for one scan of `dir`. */
export const osvArgs = (dir: string): string[] => ['run', '--rm', '-v', `${dir}:/src:ro`, image, 'scan', '-r', '--format', 'json', '/src'];

/** A finding with the folder of the file it came from, relative to the scanned checkout (`.` for the root). */
export interface FoundAdvisory extends Advisory {
  folder: string;
}

const clean = (s: unknown, max: number): string => String(s ?? '').replace(/[\r\n\t]+/g, ' ').replace(/`/g, "'").slice(0, max);

/** An advisory id becomes part of a Jira label (`advisory:<id>`), and a label cannot hold a space: keep letters, digits and . _ : - only. */
const labelId = (s: unknown, max: number): string => clean(s, max).replace(/[^A-Za-z0-9._:-]/g, '-');

interface OsvVuln {
  id?: string;
  aliases?: string[];
  summary?: string;
  details?: string;
  database_specific?: { severity?: string };
  affected?: { package?: { name?: string; ecosystem?: string }; ranges?: { type?: string; events?: { introduced?: string; fixed?: string }[] }[] }[];
}
interface OsvGroup {
  ids?: string[];
  aliases?: string[];
  max_severity?: string;
}
interface OsvPackage {
  package?: { name?: string; version?: string; ecosystem?: string };
  vulnerabilities?: OsvVuln[];
  groups?: OsvGroup[];
}
interface OsvReport {
  results?: { source?: { path?: string; type?: string }; packages?: OsvPackage[] }[];
}

/** GHSA first (what the native scanners name), then CVE, then whatever else. */
function preferredId(ids: string[]): string {
  return ids.find((i) => i.startsWith('GHSA-')) ?? ids.find((i) => i.startsWith('CVE-')) ?? ids[0] ?? 'osv:unknown';
}

/** GitHub's own severity word when a record has one, else a word for the CVSS base score OSV-Scanner computed for the group. */
function severityOf(records: OsvVuln[], group: OsvGroup): string {
  const word = records.map((v) => v.database_specific?.severity).find((x) => typeof x === 'string' && x !== '');
  if (word) return word.toLowerCase();
  const score = Number(group.max_severity);
  if (Number.isFinite(score) && score > 0) return score >= 9 ? 'critical' : score >= 7 ? 'high' : score >= 4 ? 'moderate' : 'low';
  return 'unknown';
}

const versionParts = (v: string): number[] => v.split(/[.+-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : 0));
function compareVersions(a: string, b: string): number {
  const x = versionParts(a);
  const y = versionParts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

/**
 * The version that fixes it for this package: among the fixed versions of the package's own version ranges (not the git commits OSV
 * also lists), the smallest one above the installed version, else the largest. A commit hash is never a version to raise to.
 */
function fixedIn(records: OsvVuln[], name: string, installed: string | undefined): string | undefined {
  const fixes: string[] = [];
  for (const v of records) {
    for (const a of v.affected ?? []) {
      if ((a.package?.name ?? '').toLowerCase() !== name.toLowerCase()) continue;
      for (const r of a.ranges ?? []) {
        if (r.type === 'GIT') continue;
        for (const e of r.events ?? []) {
          if (typeof e.fixed === 'string' && /^\d[0-9A-Za-z.+_-]{0,39}$/.test(e.fixed) && !/^[0-9a-f]{40}$/.test(e.fixed)) fixes.push(e.fixed);
        }
      }
    }
  }
  if (fixes.length === 0) return undefined;
  const sorted = [...new Set(fixes)].sort(compareVersions);
  return (installed ? sorted.find((f) => compareVersions(f, installed) > 0) : undefined) ?? sorted[sorted.length - 1];
}

/**
 * Reads OSV-Scanner's JSON. One advisory per GROUP: OSV lists the same advisory under several names (a PYSEC and a GHSA record) and groups
 * them, and the advisory is named by its GitHub id when it has one. The folder of each finding is the folder of the file it was found in,
 * relative to `root` (the path the scanner was given). A text that is not an object with `results` is not a report: that is a problem,
 * never an empty list.
 */
export function parseOsv(text: string, root = '/src'): { advisories?: FoundAdvisory[]; problem?: string } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { problem: 'OSV-Scanner printed no readable report' };
  }
  if (!json || typeof json !== 'object' || Array.isArray(json) || !Array.isArray((json as OsvReport).results)) return { problem: 'OSV-Scanner printed no `results` list' };
  const prefix = root.replace(/\/+$/, '');
  const out: FoundAdvisory[] = [];
  const seenAt = new Set<string>();
  for (const res of (json as OsvReport).results ?? []) {
    const file = String(res.source?.path ?? '');
    const rel = file.startsWith(prefix + '/') ? file.slice(prefix.length + 1) : file.replace(/^\/+/, '');
    const folder = dirname(rel) === '' ? '.' : dirname(rel);
    for (const pkg of res.packages ?? []) {
      const name = String(pkg.package?.name ?? '');
      if (!name) continue;
      const vulns = pkg.vulnerabilities ?? [];
      // A package with vulnerabilities and no groups (an older output) is treated as one group per record.
      const groups: OsvGroup[] = (pkg.groups ?? []).length > 0 ? pkg.groups! : vulns.map((v) => ({ ids: [v.id ?? ''], aliases: v.aliases ?? [] }));
      for (const g of groups) {
        const ids = [...new Set([...(g.ids ?? []), ...(g.aliases ?? [])].filter((x): x is string => typeof x === 'string' && x.length > 0))];
        if (ids.length === 0) continue;
        const records = vulns.filter((v) => (v.id && ids.includes(v.id)) || (v.aliases ?? []).some((a) => ids.includes(a)));
        const id = preferredId(ids);
        // The same file can be reported twice (once as a lock file, once resolved); one advisory in one folder is one finding.
        const once = `${folder}\u0000${name}\u0000${id}`;
        if (seenAt.has(once)) continue;
        seenAt.add(once);
        const title = records.map((v) => v.summary).find((x) => typeof x === 'string' && x.trim() !== '') ?? records.map((v) => v.details).find((x) => typeof x === 'string' && x.trim() !== '');
        const fix = fixedIn(records, name, pkg.package?.version);
        out.push({
          id: labelId(id, 60),
          package: clean(name, 80),
          severity: clean(severityOf(records, g), 20),
          title: clean(title, 160),
          ...(fix ? { fixedIn: fix } : {}),
          aliases: ids.map((i) => labelId(i, 60)),
          folder,
        });
      }
    }
  }
  return { advisories: out };
}

export type OsvRunner = (dir: string) => Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }>;

const dockerRun: OsvRunner = async (dir) => {
  const r: ExecResult = await run('docker', osvArgs(dir), { env: planeEnv(), timeoutMs: 10 * 60_000 });
  return { code: r.code, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut };
};

/**
 * Runs OSV-Scanner over a checkout. Exit 0 means nothing found and 1 means findings; 128 means it found no file it knows. Anything
 * else, a timeout, or output that is not a report is `osv: not run (reason)`: it never hides the native result and never reads as clean.
 */
export async function runOsv(dir: string, runner: OsvRunner = dockerRun): Promise<{ advisories?: FoundAdvisory[]; note?: string; noManifest?: boolean }> {
  let r: Awaited<ReturnType<OsvRunner>>;
  try {
    r = await runner(dir);
  } catch (err) {
    return { note: `osv: not run (${clean(err instanceof Error ? err.message : err, 160)})` };
  }
  if (r.timedOut) return { note: 'osv: not run (it did not finish in 10 minutes)' };
  // `noManifest` lets a caller tell "nothing found" from "nothing to look at": a bump that removed the lock file must not read as a clean scan.
  if (r.code === 128) return { advisories: [], noManifest: true, note: 'osv: found no lock file or manifest it knows' };
  if (r.code !== 0 && r.code !== 1) return { note: `osv: not run (exit ${r.code}: ${clean(r.stderr.trim().split('\n').pop(), 140)})` };
  const parsed = parseOsv(r.stdout);
  return parsed.advisories ? { advisories: parsed.advisories } : { note: `osv: not run (${parsed.problem})` };
}
