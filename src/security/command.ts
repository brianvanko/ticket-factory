import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '../config.js';
import { redactEmails } from '../util/pii.js';
import { cloneAt, revParse, syncBranchFromOrigin } from '../util/git.js';
import { scanOne, type OneScan } from './bump.js';
import { fetchDependabotAlerts, type AlertsApi } from './dependabot.js';
import { mergeSources, type Extra } from './merge.js';
import { runOsv, type OsvRunner } from './osv.js';
import { targetLabel } from './targets.js';

export interface ScanReport {
  repo: string;
  branch: string;
  sha: string | null;
  scan: OneScan;
}

/** Scans a repo's default branch, read-only: a clone in a temporary folder, one container per target, nothing written back. */
export async function scanDefaultBranch(ctx: Context, repo: string, scan: (dir: string) => Promise<OneScan> = (dir) => scanOne(ctx, repo, dir)): Promise<ScanReport> {
  const cfg = ctx.serviceMap.repos[repo];
  if (!cfg) throw new Error(`unknown repo ${repo}; repos: ${Object.keys(ctx.serviceMap.repos).join(', ')}`);
  await syncBranchFromOrigin(cfg.path, cfg.defaultBranch);
  const sha = await revParse(cfg.path, `refs/heads/${cfg.defaultBranch}`);
  if (!sha) return { repo, branch: cfg.defaultBranch, sha: null, scan: { unsupported: `branch ${cfg.defaultBranch} not found in ${cfg.path}` } };
  const dir = mkdtempSync(join(tmpdir(), 'factory-scan-'));
  try {
    await cloneAt(cfg.path, sha, dir);
    return { repo, branch: cfg.defaultBranch, sha, scan: await scan(dir) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** One line of advisory text from outside the system: never more than one line, never an email address. */
const quoted = (s: string): string => redactEmails(s).replace(/\s+/g, ' ').trim().slice(0, 160);

/** True when every target was scanned: that is what a caller should treat as "the scan ran". */
export const scanComplete = (r: ScanReport): boolean => Boolean(r.scan.advisories) && (r.scan.notScanned?.length ?? 0) === 0;

export function renderScan(r: ScanReport): string[] {
  const out = [`${r.repo} ${r.branch}${r.sha ? ` at ${r.sha.slice(0, 12)}` : ''}`];
  if (!r.scan.targets) {
    out.push(`  not scanned: ${r.scan.unsupported ?? 'no result'}`);
    for (const n of r.scan.notes ?? []) out.push(`  ${quoted(n)}`);
    return out;
  }
  for (const t of r.scan.targets) {
    if (t.unsupported) {
      out.push(`  ${targetLabel(t)}: NOT SCANNED, ${t.unsupported}`);
      continue;
    }
    out.push(`  ${targetLabel(t)}: ${t.advisories.length} known ${t.advisories.length === 1 ? 'vulnerability' : 'vulnerabilities'}`);
    for (const a of t.advisories) {
      out.push(`    ${a.id}  ${a.package}  ${a.severity}${a.fixedIn ? `  fixed in ${a.fixedIn}` : ''}${a.foundBy ? `  [${a.foundBy.join(', ')}]` : ''}`);
      if (a.title) out.push(`      "${quoted(a.title)}"`);
    }
  }
  for (const n of r.scan.notes ?? []) out.push(`  ${quoted(n)}`);
  return out;
}

/** The JSON form: the same facts, advisory titles reduced to one quoted line. */
export function scanJson(r: ScanReport): unknown {
  return {
    repo: r.repo,
    branch: r.branch,
    sha: r.sha,
    complete: scanComplete(r),
    ...(r.scan.unsupported && !r.scan.targets ? { unsupported: r.scan.unsupported } : {}),
    targets: (r.scan.targets ?? []).map((t) => ({
      path: t.path,
      ecosystem: t.ecosystem,
      ...(t.unsupported ? { unsupported: t.unsupported } : {}),
      advisories: t.advisories.map((a) => ({ id: a.id, package: a.package, severity: a.severity, ...(a.fixedIn ? { fixedIn: a.fixedIn } : {}), ...(a.foundBy ? { foundBy: a.foundBy } : {}), title: quoted(a.title) })),
    })),
    ...(r.scan.notes && r.scan.notes.length > 0 ? { notes: r.scan.notes.map(quoted) } : {}),
  };
}

export interface SourceOptions {
  osv: boolean;
  githubAlerts: boolean;
  /** `owner/name` for the alerts; absent when the service map gives the repo no `github:` entry. */
  slug?: string;
  /** A GitHub client with the factory's token, or null when there is no token. */
  alertsApi?: AlertsApi | null;
  osvRunner?: OsvRunner;
}

/**
 * The native scan with the other free sources merged in, for `factory scan --osv` and `--github-alerts`. A source that cannot answer adds a
 * plain note and leaves the rest as it was; it never turns a scanned repo into an unscanned one.
 */
export async function addSources(native: OneScan, dir: string, o: SourceOptions): Promise<OneScan> {
  if (!o.osv && !o.githubAlerts) return native;
  const extras: Extra[] = [];
  const notes: string[] = [];
  if (o.osv) {
    const r = await runOsv(dir, o.osvRunner);
    if (r.advisories) extras.push({ source: 'osv', advisories: r.advisories });
    if (r.note) notes.push(r.note);
  }
  if (o.githubAlerts) {
    if (!o.slug) notes.push('github alerts: not run (this repo has no `github:` entry in the service map)');
    else if (!o.alertsApi) notes.push('github alerts: not run (no GITHUB_TOKEN)');
    else {
      const r = await fetchDependabotAlerts(o.alertsApi, o.slug);
      if (r.advisories) extras.push({ source: 'github', advisories: r.advisories });
      if (r.note) notes.push(r.note);
    }
  }
  return mergeSources(native, extras, notes);
}
