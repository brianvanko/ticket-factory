import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RepoSchema } from '../src/config.js';
import { scanOne, scanPair, type TargetRunner } from '../src/security/bump.js';
import { renderScan, scanComplete, scanJson, type ScanReport } from '../src/security/command.js';
import { targetSpec, type Advisory } from '../src/security/scan.js';
import { discoverTargets } from '../src/security/targets.js';
import { decideGate } from '../src/verify/evidence.js';
import { PlanSchema } from '../src/plan/schema.js';
import { PLAN, makeWorld, manifest } from './helpers.js';

/** Writes files into a fresh folder, creating folders as needed, and returns the folder. */
const tree = (files: Record<string, string>, into?: string): string => {
  const dir = into ?? mkdtempSync(join(tmpdir(), 'targets-'));
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), c);
  }
  return dir;
};

describe('finding what to scan in a repo', () => {
  it('finds a Python root and a nested Node project, each in its own ecosystem', () => {
    const dir = tree({ 'requirements.txt': 'flask==2.0.0\n', 'dashboard/package.json': '{}', 'dashboard/package-lock.json': '{}', 'dashboard/node_modules/x/package.json': '{}', 'tests/fixtures/package.json': '{}' });
    expect(discoverTargets(dir)).toEqual([
      { path: '.', ecosystem: 'python' },
      { path: 'dashboard', ecosystem: 'node' },
    ]);
  });

  it('reports a package.json with no lock file as a target that cannot be scanned, never as clean', () => {
    const found = discoverTargets(tree({ 'web/package.json': '{}' }));
    expect(found).toHaveLength(1);
    expect(found[0]!.unsupported).toContain('no lock file');
  });

  it('leaves out workspace members that a parent lock file covers', () => {
    const found = discoverTargets(tree({ 'package.json': '{}', 'pnpm-lock.yaml': '', 'packages/a/package.json': '{}', 'packages/b/package.json': '{}' }));
    expect(found).toEqual([{ path: '.', ecosystem: 'node' }]);
  });

  it('finds Go and Rust, says Rust has no scanner, and stops three folders down', () => {
    const found = discoverTargets(tree({ 'svc/go.mod': 'module x', 'crate/Cargo.toml': '', 'a/b/c/d/requirements.txt': 'x' }));
    expect(found.map((t) => `${t.path}:${t.ecosystem}`)).toEqual(['crate:rust', 'svc:go']);
    expect(found[0]!.unsupported).toContain('rust');
  });

  it('finds nothing in a folder that is not there', () => {
    expect(discoverTargets(join(tmpdir(), 'no-such-folder-for-targets'))).toEqual([]);
  });
});

describe('how a target is scanned', () => {
  const facts = { path: '.', ecosystem: 'python', own: true, hasPnpmLock: false, hasYarnLock: false, requirements: [] as string[] };
  const cmds = (f: Parameters<typeof targetSpec>[0]) => (targetSpec(f) as { commands: string[] }).commands;

  it("scans the repo's own root ecosystem as it always has, from the installed packages", () => {
    expect(cmds(facts)).toEqual(['python -m pip install -q pip-audit', expect.stringContaining('pip-audit -f json')]);
    expect(cmds({ ...facts, ecosystem: 'node' })[0]).toContain('npm audit');
  });

  it('moves into the folder of a nested target and uses its own lock file', () => {
    const c = cmds({ ...facts, path: 'dashboard', ecosystem: 'node', own: false, hasPnpmLock: true });
    expect(c).toHaveLength(1);
    expect(c[0]).toContain("cd 'dashboard' && pnpm audit --json");
  });

  it('scans another Python target from its requirements files, and says when it has none', () => {
    const c = cmds({ ...facts, path: 'worker', own: false, requirements: ['requirements.txt', 'requirements-dev.txt'] });
    expect(c.at(-1)).toContain("-r 'requirements.txt' -r 'requirements-dev.txt'");
    expect(targetSpec({ ...facts, path: 'worker', own: false })).toHaveProperty('unsupported');
  });

  it("refuses yarn and rust, and uses a repo's own commands when it gives them", () => {
    expect(targetSpec({ ...facts, ecosystem: 'node', hasYarnLock: true })).toHaveProperty('unsupported');
    expect(targetSpec({ ...facts, ecosystem: 'rust' })).toHaveProperty('unsupported');
    const c = cmds({ ...facts, path: 'ui', ecosystem: 'node', own: false, commands: ['./make-report.sh'] });
    expect(c[0]).toContain("cd 'ui' && ./make-report.sh");
    expect(c[0]).toContain('FACTORY_SCAN_EXIT=');
  });

  it('keeps a configured scan path inside the repo', () => {
    const base = { path: '.', defaultBranch: 'main', service: 's', commands: { install: 'i', l0: 'l', l1: 'l', testFiles: 't' } };
    expect(RepoSchema.safeParse({ ...base, scan: { targets: [{ path: 'dashboard', ecosystem: 'node' }] } }).success).toBe(true);
    expect(RepoSchema.safeParse({ ...base, scan: { targets: [{ path: '../other', ecosystem: 'node' }] } }).success).toBe(false);
    expect(RepoSchema.safeParse({ ...base, scan: { targets: [{ path: '/etc', ecosystem: 'node' }] } }).success).toBe(false);
  });
});

const adv = (id: string, pkg = 'p'): Advisory => ({ id, package: pkg, severity: 'high', title: `title of ${id}` });

/** A fake scanner: the advisories each target reports in each checkout, keyed `base:<path>` or `cand:<path>`. */
const fakeRunner =
  (answers: Record<string, Advisory[] | string>): TargetRunner =>
  async (_ctx, _cfg, dir, t) => {
    const a = answers[`${dir.split('/').pop()}:${t.path}`];
    if (a === undefined) return { advisories: [] };
    return typeof a === 'string' ? { problem: a } : { advisories: a };
  };

describe('scanning every part of a repo before and after a change', () => {
  const world = makeWorld();
  /** A base and a candidate checkout, each a Python root and a Node dashboard. */
  const dirs = () => {
    const root = mkdtempSync(join(tmpdir(), 'pair-'));
    const files = (flask: string) => ({ 'requirements.txt': `flask==${flask}\n`, 'dashboard/package.json': '{}', 'dashboard/package-lock.json': '{}' });
    return { base: tree(files('2.0.0'), join(root, 'base')), cand: tree(files('2.3.2'), join(root, 'cand')) };
  };
  const bumpGate = (r: Awaited<ReturnType<typeof scanPair>>) => {
    const plan = PlanSchema.parse(PLAN);
    const good = manifest({ ticket: 'SEC-1', round: 0, plan, repos: [], pinned: {}, outDir: '' });
    const repro = { grade: 'R2' as const, failedOnBase: true, passedOnCandidate: true, detail: 'ok' };
    return decideGate({ ...good, plan, repro, levels: good.levels, security: { repos: [r] }, bump: { advisories: ['PYSEC-1'] } });
  };

  it('fixes a vulnerability in one part and leaves the other clean: the diff says where each came from', async () => {
    const { base, cand } = dirs();
    const r = await scanPair(world.ctx, 'api', base, cand, fakeRunner({ 'base:.': [adv('PYSEC-1', 'flask')] }));
    expect(r.unsupported).toBeUndefined();
    expect(r.targets?.map((t) => t.path)).toEqual(['.', 'dashboard']);
    expect(r.diff!.fixed.map((a) => `${a.id}@${a.target}`)).toEqual(['PYSEC-1@. (python)']);
    expect(r.diff!.introduced).toEqual([]);
    expect(r.notScanned).toBeUndefined();
    expect(bumpGate(r).gate).toBe('pass');
  });

  it('does not mix the same advisory id found in two different parts', async () => {
    const { base, cand } = dirs();
    const run = fakeRunner({ 'base:.': [adv('GHSA-same', 'lodash')], 'base:dashboard': [adv('GHSA-same', 'lodash')], 'cand:dashboard': [adv('GHSA-same', 'lodash')] });
    const r = await scanPair(world.ctx, 'api', base, cand, run);
    expect(r.diff!.fixed.map((a) => a.target)).toEqual(['. (python)']);
    expect(r.diff!.remaining.map((a) => a.target)).toEqual(['dashboard (node)']);
  });

  it('sees a vulnerability a bump adds in the second part, and the gate fails it', async () => {
    const { base, cand } = dirs();
    const r = await scanPair(world.ctx, 'api', base, cand, fakeRunner({ 'base:.': [adv('PYSEC-1', 'flask')], 'cand:dashboard': [adv('GHSA-new', 'left-pad')] }));
    expect(r.diff!.introduced.map((a) => a.id)).toEqual(['GHSA-new']);
    const v = bumpGate(r);
    expect(v.gate).toBe('fail');
    expect(v.reasons.join()).toContain('introduces known vulnerabilities: GHSA-new');
  });

  it('flags, never passes, a bump when one part could not be scanned', async () => {
    const { base, cand } = dirs();
    const r = await scanPair(world.ctx, 'api', base, cand, fakeRunner({ 'base:.': [adv('PYSEC-1', 'flask')], 'cand:dashboard': 'the scanner timed out' }));
    expect(r.diff).toBeDefined();
    expect(r.notScanned).toEqual(['dashboard (node): the scan could not run (the scanner timed out)']);
    const v = bumpGate(r);
    expect(v.gate).toBe('flagged');
    expect(v.reasons.join()).toContain('part of the repo could not be scanned');
  });

  it('is unsupported when nothing at all could be scanned', async () => {
    const { base, cand } = dirs();
    const r = await scanPair(world.ctx, 'api', base, cand, fakeRunner({ 'cand:.': 'the install command failed', 'cand:dashboard': 'the scanner timed out' }));
    expect(r.unsupported).toContain('. (python)');
    expect(r.unsupported).toContain('dashboard (node)');
    expect(r.diff).toBeUndefined();
  });

  it('treats a part that is new in the candidate as having no vulnerabilities before', async () => {
    const { base, cand } = dirs();
    tree({ 'worker/requirements.txt': 'x==1\n' }, cand);
    const r = await scanPair(world.ctx, 'api', base, cand, fakeRunner({ 'cand:worker': [adv('PYSEC-9', 'x')] }));
    expect(r.diff!.introduced.map((a) => a.id)).toEqual(['PYSEC-9']);
  });

  it('behaves as it did for a repo with one part: no target tags and the old reason text', async () => {
    const cand = tree({ 'requirements.txt': 'flask==2.0.0\n' });
    const base = tree({ 'requirements.txt': 'flask==2.0.0\n' });
    const ok = await scanPair(world.ctx, 'api', base, cand, async () => ({ advisories: [adv('PYSEC-1', 'flask')] }));
    expect(ok.targets).toBeUndefined();
    expect(ok.before[0]!.target).toBeUndefined();
    const failed = await scanPair(world.ctx, 'api', base, cand, async () => ({ problem: 'the install command failed' }));
    expect(failed.unsupported).toBe('the scan could not run (the install command failed)');
  });

  it('says so when a folder has nothing it can recognise', async () => {
    const r = await scanOne(world.ctx, 'api', tree({ 'README.md': 'x' }), async () => ({ advisories: [] }));
    expect(r.unsupported).toContain('unknown');
    expect(r.advisories).toBeUndefined();
  });
});

describe('the scan command output', () => {
  const report = (targets: NonNullable<ScanReport['scan']['targets']>, notScanned?: string[]): ScanReport => ({
    repo: 'api',
    branch: 'main',
    sha: 'a'.repeat(40),
    scan: { advisories: targets.flatMap((t) => t.advisories), targets, ...(notScanned ? { notScanned } : {}) },
  });

  it('lists each part and advisory, quoting titles on one line with no email address', () => {
    const r = report(
      [
        { path: '.', ecosystem: 'python', advisories: [{ id: 'PYSEC-1', package: 'flask', severity: 'unknown', fixedIn: '2.3.2', title: 'bad\nthing reported by someone@example.com' }] },
        { path: 'dashboard', ecosystem: 'node', unsupported: 'the scanner timed out', advisories: [] },
      ],
      ['dashboard (node): the scanner timed out'],
    );
    const text = renderScan(r).join('\n');
    expect(text).toContain('. (python): 1 known vulnerability');
    expect(text).toContain('PYSEC-1  flask  unknown  fixed in 2.3.2');
    expect(text).toContain('dashboard (node): NOT SCANNED');
    expect(text).not.toContain('@example.com');
    expect(JSON.stringify(scanJson(r))).not.toContain('@example.com');
    expect(scanComplete(r)).toBe(false);
  });

  it('is complete when every part was scanned, even with advisories', () => {
    expect(scanComplete(report([{ path: '.', ecosystem: 'node', advisories: [{ id: 'A', package: 'p', severity: 'low', title: '' }] }]))).toBe(true);
    expect(scanComplete({ repo: 'api', branch: 'main', sha: null, scan: { unsupported: 'branch main not found' } })).toBe(false);
  });
});
