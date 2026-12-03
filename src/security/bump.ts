import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Context, RepoConfig } from '../config.js';
import { detectRepo } from '../onboard.js';
import { Workbench } from '../verify/docker.js';
import { toolchainImage } from '../verify/toolchain.js';
import { diffScans, splitScanExit, targetSpec, type Advisory, type ScanDiff, type ScanSpec } from './scan.js';
import { mergeSources } from './merge.js';
import { runOsv, type OsvRunner } from './osv.js';
import { discoverTargets, targetLabel, type ScanTarget } from './targets.js';

/** The result for one part of a repo (a folder with its own manifest). */
export interface TargetScan {
  path: string;
  ecosystem: string;
  /** Set when this target cannot be scanned; its advisories are then empty and mean nothing. */
  unsupported?: string;
  before: Advisory[];
  after: Advisory[];
  diff?: ScanDiff;
}

export interface RepoScan {
  repo: string;
  /** Set when nothing in the repo could be scanned; nothing else is then filled in. */
  unsupported?: string;
  /** Every scanned target together. With more than one target each advisory carries the target it came from. */
  before: Advisory[];
  after: Advisory[];
  diff?: ScanDiff;
  /** One entry per target, for a repo with more than one. */
  targets?: TargetScan[];
  /** Targets that could not be scanned while others could, as `path (ecosystem): reason`. The gate flags these, never passes. */
  notScanned?: string[];
}

export interface SecurityResult {
  repos: RepoScan[];
}

/** The advisories of one checkout, one entry per target. */
export interface OneScan {
  /** All scanned targets together. Absent when nothing could be scanned. */
  advisories?: Advisory[];
  unsupported?: string;
  targets?: { path: string; ecosystem: string; unsupported?: string; advisories: Advisory[] }[];
  notScanned?: string[];
  /** Plain lines about the other sources (`osv: not run (...)`, `github alerts: not available ...`). Never findings. */
  notes?: string[];
}

const MAX_TARGETS = 8;

/** The targets to scan in a checkout: the repo's own list when it gives one, else every manifest found, else the main ecosystem. */
export function resolveTargets(cfg: RepoConfig, dir: string, repo: string): { targets: ScanTarget[]; own: string } {
  const own = detectRepo(dir, repo).ecosystem;
  if (cfg.scan?.targets) return { targets: cfg.scan.targets.map((t) => ({ path: t.path, ecosystem: t.ecosystem, ...(t.commands ? { commands: t.commands } : {}) })), own };
  const found = discoverTargets(dir);
  if (found.length > 0) return { targets: found.slice(0, MAX_TARGETS), own };
  // Nothing was found by manifest: scan the one ecosystem the repo was recognised as, at its root, as before.
  const fallback: ScanTarget = { path: '.', ecosystem: own, ...(own === 'unknown' ? { unsupported: 'no vulnerability scanner is wired up for unknown repos yet' } : {}) };
  return { targets: [fallback], own };
}

const toolchainFor = (cfg: RepoConfig, ecosystem: string, own: string): string | undefined => (ecosystem === own ? cfg.toolchain : ecosystem === 'python' ? 'python' : ecosystem === 'go' ? 'go' : undefined);

function factsOf(t: ScanTarget, dir: string, own: string) {
  const folder = join(dir, t.path);
  let requirements: string[] = [];
  try {
    requirements = readdirSync(folder).filter((f) => /^requirements.*\.txt$/.test(f)).sort();
  } catch {
    // a folder that is not there has no requirements
  }
  return {
    path: t.path,
    ecosystem: t.ecosystem,
    ...(t.commands ? { commands: t.commands } : {}),
    own: t.ecosystem === own,
    hasPnpmLock: existsSync(join(folder, 'pnpm-lock.yaml')),
    hasYarnLock: existsSync(join(folder, 'yarn.lock')),
    requirements,
  };
}

/** Scans one target of one checkout: installs the repo's own packages when the target is its main ecosystem, then runs the audit tool and parses what it prints. */
async function scanTargetDir(ctx: Context, cfg: RepoConfig, dir: string, t: ScanTarget, own: string, spec: ScanSpec): Promise<{ advisories?: Advisory[]; problem?: string }> {
  const image = await toolchainImage(ctx, toolchainFor(cfg, t.ecosystem, own));
  const bench = new Workbench(image, dir, ctx.config.agent.memory);
  try {
    const timeoutMs = ctx.config.verification.commandTimeoutMinutes * 60_000;
    if (t.ecosystem === own) {
      const install = await bench.exec(cfg.commands.install, { timeoutMs });
      if (install.code !== 0) return { problem: 'the install command failed' };
    }
    let last = '';
    for (const c of spec.commands) {
      const r = await bench.exec(c, { timeoutMs });
      // A scan that was killed by the timeout has printed some of its output and no exit status. A partial report (govulncheck
      // prints its config record first) reads as "no findings", which would certify a bump nobody checked.
      if (r.timedOut) return { problem: 'the scanner timed out' };
      last = r.stdout;
    }
    // Audit tools exit non-zero when they find something, so the exit status is read from a trailer the command prints, and
    // only the scanner's own ok statuses count. Unreadable output or any other status is a failed scan, never an empty list.
    const { output, exit } = splitScanExit(last);
    if (exit === null) return { problem: 'the scanner did not finish (no exit status was printed)' };
    if (!spec.okExit.includes(exit)) return { problem: `the scanner exited ${exit}` };
    if (!spec.valid(output)) return { problem: 'the scanner did not produce a readable report' };
    return { advisories: spec.parse(output) };
  } finally {
    await bench.stop();
  }
}

type Outcome = { advisories?: Advisory[]; unsupported?: string };

/** One target of one checkout: its advisories, or why it could not be scanned. A target folder that is not in this checkout has none. */
async function scanOneTarget(ctx: Context, cfg: RepoConfig, dir: string, t: ScanTarget, own: string, allowMissing: boolean, run: TargetRunner): Promise<Outcome> {
  if (t.unsupported) return { unsupported: t.unsupported };
  if (allowMissing && t.path !== '.' && !existsSync(join(dir, t.path))) return { advisories: [] };
  const spec = targetSpec(factsOf(t, dir, own));
  if ('unsupported' in spec) return { unsupported: spec.unsupported };
  const r = await run(ctx, cfg, dir, t, own, spec);
  return r.advisories ? { advisories: r.advisories } : { unsupported: `the scan could not run (${r.problem})` };
}

/** Runs one target's scan in a container. Replaced in tests, which never start Docker. */
export type TargetRunner = (ctx: Context, cfg: RepoConfig, dir: string, t: ScanTarget, own: string, spec: ScanSpec) => Promise<{ advisories?: Advisory[]; problem?: string }>;

const tag = (list: Advisory[], label: string, on: boolean): Advisory[] => (on ? list.map((a) => ({ ...a, target: label })) : list);

/** The vulnerability picture of a repo before and after a change, from the same scanner run on both checkouts, for every target. */
export async function scanPair(ctx: Context, repo: string, baseDir: string, candDir: string, run: TargetRunner = scanTargetDir, osvRunner?: OsvRunner): Promise<RepoScan> {
  const cfg = ctx.serviceMap.repos[repo]!;
  // Targets come from the candidate: a bump may add a manifest, and the base then has nothing to compare against.
  const { targets, own } = resolveTargets(cfg, candDir, repo);
  const many = targets.length > 1;
  const done: TargetScan[] = [];
  for (const t of targets) {
    const before = await scanOneTarget(ctx, cfg, baseDir, t, own, true, run);
    const after = await scanOneTarget(ctx, cfg, candDir, t, own, false, run);
    const reason = after.unsupported ?? before.unsupported;
    if (reason || !before.advisories || !after.advisories) {
      done.push({ path: t.path, ecosystem: t.ecosystem, unsupported: reason ?? 'no result', before: [], after: [] });
      continue;
    }
    const label = targetLabel(t);
    const b = tag(before.advisories, label, many);
    const a = tag(after.advisories, label, many);
    done.push({ path: t.path, ecosystem: t.ecosystem, before: b, after: a, diff: diffScans(b, a) });
  }
  let scanned = done.filter((d) => !d.unsupported);
  const notScanned = done.filter((d) => d.unsupported).map((d) => `${targetLabel(d)}: ${d.unsupported}`);
  if (scanned.length === 0) {
    return { repo, unsupported: many ? notScanned.join('; ') : done[0]?.unsupported ?? 'no scan targets', before: [], after: [], ...(many ? { targets: done } : {}) };
  }
  // A repo that opted in (`scan.osv`) also has OSV-Scanner's findings in both lists, so an advisory only OSV knows can be shown fixed.
  // OSV must answer on BOTH sides or on neither: one side merged and the other not would make every OSV finding look fixed or new.
  if (cfg.scan?.osv) {
    const ob = await runOsv(baseDir, osvRunner);
    const oa = await runOsv(candDir, osvRunner);
    // The base had a manifest OSV knows and the candidate has none: the change deleted or moved it. Its advisories did not get fixed, they
    // became unreadable, so the OSV result is not used. No manifest on the base, or on neither side, is fine.
    const vanished = Boolean(ob.advisories && oa.advisories && oa.noManifest && !ob.noManifest);
    if (ob.advisories && oa.advisories && !vanished) {
      const side = (which: 'before' | 'after', found: NonNullable<typeof ob.advisories>) =>
        mergeSources({ targets: scanned.map((d) => ({ path: d.path, ecosystem: d.ecosystem, advisories: d[which] })) }, [{ source: 'osv', advisories: found }], [], many).targets ?? [];
      const mb = side('before', ob.advisories);
      const ma = side('after', oa.advisories);
      const find = (list: typeof mb, d: { path: string; ecosystem: string }) => list.find((x) => x.path === d.path && x.ecosystem === d.ecosystem)?.advisories ?? [];
      const merged: TargetScan[] = scanned.map((d) => {
        const b = find(mb, d);
        const a = find(ma, d);
        return { path: d.path, ecosystem: d.ecosystem, before: b, after: a, diff: diffScans(b, a) };
      });
      // Findings in a folder that is no scan target come back as targets of their own, one per side.
      const own = new Set(scanned.map((d) => `${d.path}\u0000${d.ecosystem}`));
      for (const t of mb.filter((x) => !own.has(`${x.path}\u0000${x.ecosystem}`))) {
        const b = t.advisories;
        const a = find(ma, t);
        merged.push({ path: t.path, ecosystem: t.ecosystem, before: b, after: a, diff: diffScans(b, a) });
      }
      for (const t of ma.filter((x) => !own.has(`${x.path}\u0000${x.ecosystem}`) && !mb.some((y) => y.path === x.path && y.ecosystem === x.ecosystem))) {
        merged.push({ path: t.path, ecosystem: t.ecosystem, before: [], after: t.advisories, diff: diffScans([], t.advisories) });
      }
      scanned = merged;
      done.splice(0, done.length, ...done.filter((d) => d.unsupported), ...merged);
    } else {
      const why = vanished ? 'the candidate has no lock file or manifest OSV knows, but the base had one' : ((ob.advisories ? oa.note : ob.note) ?? 'no answer');
      notScanned.push(`osv: not run (${why}), so the scan covers only the native scanners`);
    }
  }
  const before = scanned.flatMap((d) => d.before);
  const after = scanned.flatMap((d) => d.after);
  return { repo, before, after, diff: diffScans(before, after), ...(many ? { targets: done } : {}), ...(notScanned.length > 0 ? { notScanned } : {}) };
}

/** Scans a single checkout, for finding what a bump ticket should fix, and for `factory scan`. */
export async function scanOne(ctx: Context, repo: string, dir: string, run: TargetRunner = scanTargetDir): Promise<OneScan> {
  const cfg = ctx.serviceMap.repos[repo]!;
  const { targets, own } = resolveTargets(cfg, dir, repo);
  const many = targets.length > 1;
  const done: NonNullable<OneScan['targets']> = [];
  for (const t of targets) {
    const r = await scanOneTarget(ctx, cfg, dir, t, own, false, run);
    done.push({ path: t.path, ecosystem: t.ecosystem, ...(r.unsupported ? { unsupported: r.unsupported } : {}), advisories: tag(r.advisories ?? [], targetLabel(t), many) });
  }
  const scanned = done.filter((d) => !d.unsupported);
  const notScanned = done.filter((d) => d.unsupported).map((d) => `${targetLabel(d)}: ${d.unsupported}`);
  if (scanned.length === 0) return { unsupported: many ? notScanned.join('; ') : done[0]?.unsupported ?? 'no scan targets', targets: done, notScanned };
  return { advisories: scanned.flatMap((d) => d.advisories), targets: done, ...(notScanned.length > 0 ? { notScanned } : {}) };
}
