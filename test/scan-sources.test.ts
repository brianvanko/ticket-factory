import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RepoSchema } from '../src/config.js';
import { scanPair, type OneScan, type TargetRunner } from '../src/security/bump.js';
import { addSources, renderScan, scanComplete, scanJson, type ScanReport } from '../src/security/command.js';
import { ALERTS_OFF, fetchDependabotAlerts, mapAlerts, type AlertsApi } from '../src/security/dependabot.js';
import { mergeSources } from '../src/security/merge.js';
import { parseOsv, runOsv, type FoundAdvisory, type OsvRunner } from '../src/security/osv.js';
import type { Advisory } from '../src/security/scan.js';
import { HttpError } from '../src/util/http.js';
import { makeWorld } from './helpers.js';

const tree = (files: Record<string, string>, into?: string): string => {
  const dir = into ?? mkdtempSync(join(tmpdir(), 'sources-'));
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), c);
  }
  return dir;
};

/** A report in the shape OSV-Scanner prints: one result per file, one package per dependency, vulnerabilities with aliases. */
const osvReport = (file: string, pkgs: { name: string; ecosystem?: string; vulns: { id: string; aliases?: string[]; summary?: string; sev?: string; fixed?: string }[]; score?: string }[]): string =>
  JSON.stringify({
    results: [
      {
        source: { path: file, type: 'lockfile' },
        packages: pkgs.map((p) => ({
          package: { name: p.name, version: '1.0.0', ecosystem: p.ecosystem ?? 'npm' },
          vulnerabilities: p.vulns.map((v) => ({
            id: v.id,
            aliases: v.aliases ?? [],
            summary: v.summary ?? `summary of ${v.id}`,
            ...(v.sev ? { database_specific: { severity: v.sev } } : {}),
            affected: [{ package: { name: p.name, ecosystem: p.ecosystem ?? 'npm' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, ...(v.fixed ? [{ fixed: v.fixed }] : [])] }] }],
          })),
          groups: p.vulns.map((v) => ({ ids: [v.id, ...(v.aliases ?? [])], aliases: [v.id, ...(v.aliases ?? [])], max_severity: p.score ?? '7.5' })),
        })),
      },
    ],
  });

const adv = (id: string, pkg: string, extra: Partial<Advisory> = {}): Advisory => ({ id, package: pkg, severity: 'high', title: `title of ${id}`, ...extra });
const found = (id: string, pkg: string, folder: string, extra: Partial<FoundAdvisory> = {}): FoundAdvisory => ({ ...adv(id, pkg), folder, ...extra });

describe('reading OSV-Scanner output', () => {
  it('names the advisory by its GitHub id, keeps the other names as aliases, and takes the fixed version and the folder', () => {
    const text = osvReport('/src/dashboard/package-lock.json', [{ name: 'minimist', vulns: [{ id: 'GHSA-xvch-5gv4-984h', aliases: ['CVE-2021-44906'], sev: 'CRITICAL', fixed: '1.2.6' }] }]);
    const { advisories } = parseOsv(text);
    expect(advisories).toEqual([
      { id: 'GHSA-xvch-5gv4-984h', package: 'minimist', severity: 'critical', title: 'summary of GHSA-xvch-5gv4-984h', fixedIn: '1.2.6', aliases: ['GHSA-xvch-5gv4-984h', 'CVE-2021-44906'], folder: 'dashboard' },
    ]);
  });

  it('prefers a GitHub id over the id OSV lists first, and uses the CVSS score when there is no severity word', () => {
    const text = osvReport('/src/requirements.txt', [{ name: 'requests', ecosystem: 'PyPI', score: '9.8', vulns: [{ id: 'PYSEC-2018-28', aliases: ['CVE-2018-18074', 'GHSA-x84v-xcm2-53pg'] }] }]);
    const a = parseOsv(text).advisories![0]!;
    expect(a.id).toBe('GHSA-x84v-xcm2-53pg');
    expect(a.severity).toBe('critical');
    expect(a.folder).toBe('.');
  });

  it('is a problem, not an empty list, when the output is not a report', () => {
    expect(parseOsv('not json').problem).toContain('no readable report');
    expect(parseOsv('{"foo": 1}').problem).toContain('no `results` list');
    expect(parseOsv('[]').problem).toContain('no `results` list');
  });
});

describe('running OSV-Scanner', () => {
  const answer = (code: number, stdout = '', extra: Partial<Awaited<ReturnType<OsvRunner>>> = {}): OsvRunner => async () => ({ code, stdout, stderr: '', timedOut: false, ...extra });

  it('reads findings on exit 1 and an empty list on exit 0', async () => {
    const text = osvReport('/src/package-lock.json', [{ name: 'minimist', vulns: [{ id: 'GHSA-aaaa-bbbb-cccc' }] }]);
    expect((await runOsv('/x', answer(1, text))).advisories).toHaveLength(1);
    expect((await runOsv('/x', answer(0, '{"results":[]}'))).advisories).toEqual([]);
  });

  it('says it found no file it knows on exit 128, and says not run for anything else, never clean', async () => {
    expect((await runOsv('/x', answer(128))).note).toContain('no lock file or manifest');
    const crashed = await runOsv('/x', answer(2, '', { stderr: 'could not reach osv.dev\n' }));
    expect(crashed.advisories).toBeUndefined();
    expect(crashed.note).toContain('osv: not run (exit 2: could not reach osv.dev)');
    expect((await runOsv('/x', answer(0, 'garbage'))).note).toContain('osv: not run');
    expect((await runOsv('/x', answer(0, '', { timedOut: true }))).note).toContain('did not finish');
    expect((await runOsv('/x', async () => { throw new Error('docker is not running'); })).note).toContain('docker is not running');
  });
});

describe('merging sources into the native scan', () => {
  const native = (): OneScan => ({
    advisories: [adv('PYSEC-2018-28', 'requests')],
    targets: [{ path: '.', ecosystem: 'python', advisories: [adv('PYSEC-2018-28', 'requests')] }, { path: 'dashboard', ecosystem: 'node', advisories: [adv('GHSA-aaaa-bbbb-cccc', 'next', { target: 'dashboard (node)' })] }],
  });

  it('lists an advisory both sources found once, whatever each calls it, with both sources', () => {
    const osv = [found('GHSA-x84v-xcm2-53pg', 'requests', '.', { aliases: ['PYSEC-2018-28', 'GHSA-x84v-xcm2-53pg'] })];
    const merged = mergeSources(native(), [{ source: 'osv', advisories: osv }], []);
    const py = merged.targets![0]!.advisories;
    expect(py).toHaveLength(1);
    expect(py[0]!.id).toBe('PYSEC-2018-28');
    expect(py[0]!.foundBy).toEqual(['audit', 'osv']);
  });

  it('marks a finding only OSV knows with only OSV, and one only the native scanner knows with only the audit', () => {
    const merged = mergeSources(native(), [{ source: 'osv', advisories: [found('GHSA-new0-new0-new0', 'hono', 'dashboard')] }], []);
    const dash = merged.targets![1]!.advisories;
    expect(dash.map((a) => `${a.package}:${a.foundBy!.join('+')}`)).toEqual(['next:audit', 'hono:osv']);
    expect(dash[1]!.target).toBe('dashboard (node)');
    expect(merged.advisories).toHaveLength(3);
  });

  it('does not treat the same id in two different packages as one advisory', () => {
    const merged = mergeSources(native(), [{ source: 'osv', advisories: [found('PYSEC-2018-28', 'urllib3', '.')] }], []);
    expect(merged.targets![0]!.advisories.map((a) => a.package)).toEqual(['requests', 'urllib3']);
  });

  it('gives a finding in a folder that is no scan target a target of its own, so it is not lost', () => {
    const merged = mergeSources(native(), [{ source: 'osv', advisories: [found('GHSA-mcp0-mcp0-mcp0', 'hono', 'mcp')] }], []);
    expect(merged.targets!.map((t) => t.path)).toEqual(['.', 'dashboard', 'mcp']);
    expect(merged.targets![2]!.advisories[0]!.foundBy).toEqual(['osv']);
  });

  it('keeps the native result and says so when a source did not answer', () => {
    const merged = mergeSources(native(), [], ['osv: not run (exit 2)']);
    expect(merged.advisories).toHaveLength(2);
    expect(merged.notes).toEqual(['osv: not run (exit 2)']);
  });

  it('fills in a fixed version the native scanner did not have', () => {
    const merged = mergeSources(native(), [{ source: 'osv', advisories: [found('PYSEC-2018-28', 'requests', '.', { fixedIn: '2.20.0' })] }], []);
    expect(merged.targets![0]!.advisories[0]!.fixedIn).toBe('2.20.0');
  });
});

describe('Dependabot alerts', () => {
  const alert = (over: Record<string, unknown> = {}) => ({
    state: 'open',
    dependency: { package: { ecosystem: 'npm', name: 'next' }, manifest_path: 'dashboard/package-lock.json', scope: 'runtime' },
    security_advisory: { ghsa_id: 'GHSA-ggv3-7p47-pfv8', cve_id: 'CVE-2026-0001', summary: 'Next.js issue', severity: 'medium' },
    security_vulnerability: { package: { name: 'next' }, vulnerable_version_range: '< 16.4.6', first_patched_version: { identifier: '16.4.6' } },
    ...over,
  });

  it('maps an alert to the same shape: id, package, severity word, fixed version, aliases and the folder of its manifest', () => {
    expect(mapAlerts([alert()])).toEqual([
      { id: 'GHSA-ggv3-7p47-pfv8', package: 'next', severity: 'moderate', title: 'Next.js issue', fixedIn: '16.4.6', aliases: ['GHSA-ggv3-7p47-pfv8', 'CVE-2026-0001'], folder: 'dashboard' },
    ]);
  });

  it('puts a root manifest in the root folder, skips an alert that is not open, and leaves out a missing patched version', () => {
    const list = mapAlerts([
      alert({ dependency: { package: { name: 'requests' }, manifest_path: 'requirements.txt' }, security_vulnerability: { first_patched_version: null } }),
      alert({ state: 'dismissed' }),
    ]);
    expect(list).toHaveLength(1);
    expect(list[0]!.folder).toBe('.');
    expect(list[0]!.fixedIn).toBeUndefined();
  });

  it('reads every page through the paginated reader', async () => {
    const seen: string[] = [];
    const api: AlertsApi = { paginate: async <T>(path: string) => { seen.push(path); return [alert()] as unknown as T[]; } };
    const r = await fetchDependabotAlerts(api, 'me/shop');
    expect(seen).toEqual(['/repos/me/shop/dependabot/alerts?state=open']);
    expect(r.advisories).toHaveLength(1);
  });

  it('says how to turn alerts on for a 403 or a 404, and carries on', async () => {
    for (const status of [403, 404]) {
      const api: AlertsApi = { paginate: async () => { throw new HttpError(status, 'nope'); } };
      expect(await fetchDependabotAlerts(api, 'me/shop')).toEqual({ note: ALERTS_OFF });
    }
    expect(ALERTS_OFF).toContain('Dependabot alerts: read');
  });

  it('says not run for any other failure', async () => {
    const api: AlertsApi = { paginate: async () => { throw new HttpError(0, 'github GET failed after retries'); } };
    expect((await fetchDependabotAlerts(api, 'me/shop')).note).toContain('github alerts: not run');
  });
});

describe('factory scan with more than one source', () => {
  const nativeOne = (): OneScan => ({ advisories: [adv('PYSEC-1', 'flask')], targets: [{ path: '.', ecosystem: 'python', advisories: [adv('PYSEC-1', 'flask')] }] });
  const osvRunner = (text: string): OsvRunner => async () => ({ code: 1, stdout: text, stderr: '', timedOut: false });
  const report = (scan: OneScan): ScanReport => ({ repo: 'api', branch: 'main', sha: 'abcdef1234567890', scan });

  it('changes nothing when no extra source is asked for', async () => {
    const one = nativeOne();
    expect(await addSources(one, '/x', { osv: false, githubAlerts: false })).toBe(one);
  });

  it('merges OSV and Dependabot, shows where each finding came from and the plain notes, and still counts as scanned', async () => {
    const osv = osvReport('/src/requirements.txt', [{ name: 'flask', ecosystem: 'PyPI', vulns: [{ id: 'GHSA-flsk-flsk-flsk', aliases: ['PYSEC-1'] }, { id: 'GHSA-only-only-only' }] }]);
    const api: AlertsApi = { paginate: async () => { throw new HttpError(403, 'Resource not accessible by personal access token'); } };
    const merged = await addSources(nativeOne(), '/x', { osv: true, githubAlerts: true, slug: 'me/api', alertsApi: api, osvRunner: osvRunner(osv) });
    const text = renderScan(report(merged)).join('\n');
    expect(text).toContain('PYSEC-1  flask  high  [audit, osv]');
    expect(text).toContain('GHSA-only-only-only  flask');
    expect(text).toContain('[osv]');
    expect(text).toContain('github alerts: not available');
    expect(scanComplete(report(merged))).toBe(true);
    const json = scanJson(report(merged)) as { notes: string[]; targets: { advisories: { foundBy: string[] }[] }[] };
    expect(json.notes).toHaveLength(1);
    expect(json.targets[0]!.advisories.map((a) => a.foundBy)).toEqual([['audit', 'osv'], ['osv']]);
  });

  it('says why Dependabot alerts were not read when the repo has no GitHub entry or there is no token', async () => {
    const a = await addSources(nativeOne(), '/x', { osv: false, githubAlerts: true });
    expect(a.notes).toEqual(['github alerts: not run (this repo has no `github:` entry in the service map)']);
    const b = await addSources(nativeOne(), '/x', { osv: false, githubAlerts: true, slug: 'me/api', alertsApi: null });
    expect(b.notes).toEqual(['github alerts: not run (no GITHUB_TOKEN)']);
  });

  it('keeps the native result when OSV does not answer', async () => {
    const m = await addSources(nativeOne(), '/x', { osv: true, githubAlerts: false, osvRunner: async () => ({ code: 2, stdout: '', stderr: 'offline', timedOut: false }) });
    expect(m.advisories).toHaveLength(1);
    expect(m.notes![0]).toContain('osv: not run (exit 2: offline)');
  });
});

describe('the bump gate with OSV for a repo that opted in', () => {
  const world = makeWorld();
  const dirs = () => {
    const root = mkdtempSync(join(tmpdir(), 'osvpair-'));
    const files = { 'requirements.txt': 'flask==2.0.0\n' };
    return { base: tree(files, join(root, 'base')), cand: tree(files, join(root, 'cand')) };
  };
  const run: TargetRunner = async () => ({ advisories: [] });
  const withOsvOptIn = <T>(fn: () => Promise<T>): Promise<T> => {
    const repo = world.ctx.serviceMap.repos['api']!;
    repo.scan = RepoSchema.shape.scan.unwrap().parse({ osv: true });
    return fn().finally(() => {
      repo.scan = undefined;
    });
  };
  const osvBySide = (base: string, cand: string): OsvRunner => async (dir) => ({ code: 1, stdout: dir.endsWith('base') ? base : cand, stderr: '', timedOut: false });

  it('sees an advisory only OSV knows go away, so a ticket that names it can be shown fixed', async () => {
    const { base, cand } = dirs();
    const hit = osvReport('/src/requirements.txt', [{ name: 'flask', ecosystem: 'PyPI', vulns: [{ id: 'GHSA-only-only-only' }] }]);
    const r = await withOsvOptIn(() => scanPair(world.ctx, 'api', base, cand, run, osvBySide(hit, '{"results":[]}')));
    expect(r.diff!.fixed.map((a) => a.id)).toEqual(['GHSA-only-only-only']);
    expect(r.diff!.introduced).toEqual([]);
    expect(r.notScanned).toBeUndefined();
  });

  it('sees an advisory only OSV knows being introduced', async () => {
    const { base, cand } = dirs();
    const hit = osvReport('/src/requirements.txt', [{ name: 'flask', ecosystem: 'PyPI', vulns: [{ id: 'GHSA-new0-new0-new0' }] }]);
    const r = await withOsvOptIn(() => scanPair(world.ctx, 'api', base, cand, run, osvBySide('{"results":[]}', hit)));
    expect(r.diff!.introduced.map((a) => a.id)).toEqual(['GHSA-new0-new0-new0']);
  });

  it('uses only the native scanners on both sides, and says so, when OSV fails on either side', async () => {
    const { base, cand } = dirs();
    const flaky: OsvRunner = async (dir) => (dir.endsWith('base') ? { code: 1, stdout: osvReport('/src/requirements.txt', [{ name: 'flask', vulns: [{ id: 'GHSA-x-x-x' }] }]), stderr: '', timedOut: false } : { code: 2, stdout: '', stderr: 'offline', timedOut: false });
    const r = await withOsvOptIn(() => scanPair(world.ctx, 'api', base, cand, run, flaky));
    expect(r.diff!.fixed).toEqual([]);
    expect(r.notScanned![0]).toContain('osv: not run');
  });

  it('does not read a candidate OSV cannot find a manifest in as "everything fixed" when the base had one', async () => {
    const { base, cand } = dirs();
    const hit = osvReport('/src/requirements.txt', [{ name: 'flask', ecosystem: 'PyPI', vulns: [{ id: 'GHSA-only-only-only' }] }]);
    // OSV exits 128 on the candidate: a bump that deleted or moved the lock file would otherwise make every OSV-only advisory look fixed.
    const vanished: OsvRunner = async (dir) => (dir.endsWith('base') ? { code: 1, stdout: hit, stderr: '', timedOut: false } : { code: 128, stdout: '', stderr: 'no package sources found', timedOut: false });
    const r = await withOsvOptIn(() => scanPair(world.ctx, 'api', base, cand, run, vanished));
    expect(r.diff!.fixed).toEqual([]);
    expect(r.notScanned![0]).toContain('osv: not run');
    expect(r.notScanned![0]).toContain('the base had one');
  });

  it('still accepts no manifest on either side, and a manifest that appears only on the candidate', async () => {
    const { base, cand } = dirs();
    const none: OsvRunner = async () => ({ code: 128, stdout: '', stderr: '', timedOut: false });
    const r = await withOsvOptIn(() => scanPair(world.ctx, 'api', base, cand, run, none));
    expect(r.notScanned).toBeUndefined();
    const hit = osvReport('/src/requirements.txt', [{ name: 'flask', ecosystem: 'PyPI', vulns: [{ id: 'GHSA-new0-new0-new0' }] }]);
    const appears: OsvRunner = async (dir) => (dir.endsWith('base') ? { code: 128, stdout: '', stderr: '', timedOut: false } : { code: 1, stdout: hit, stderr: '', timedOut: false });
    const r2 = await withOsvOptIn(() => scanPair(world.ctx, 'api', base, cand, run, appears));
    expect(r2.notScanned).toBeUndefined();
    expect(r2.diff!.introduced.map((a) => a.id)).toEqual(['GHSA-new0-new0-new0']);
  });

  it('does not run OSV at all for a repo that did not opt in', async () => {
    const { base, cand } = dirs();
    const never: OsvRunner = async () => {
      throw new Error('OSV must not run');
    };
    const r = await scanPair(world.ctx, 'api', base, cand, run, never);
    expect(r.notScanned).toBeUndefined();
  });
});

describe('the repo config', () => {
  it('has scan.osv off by default and does not need targets to turn it on', () => {
    const base = { path: '/x', service: 's', commands: { install: 'i', l0: 'l', l1: 'l', testFiles: 't' } };
    expect(RepoSchema.parse(base).scan).toBeUndefined();
    const on = RepoSchema.parse({ ...base, scan: { osv: true } });
    expect(on.scan).toEqual({ osv: true });
    expect(RepoSchema.parse({ ...base, scan: { targets: [{ path: '.', ecosystem: 'node' }] } }).scan!.osv).toBe(false);
  });
});
