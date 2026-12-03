import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RequirementSchema, type Constraint, type Requirement } from '../src/plan/requirements.js';
import { requirementsSection, requirementsToLookAt } from '../src/prset/requirements-section.js';
import { git, pathsWithAddedEmail } from '../src/util/git.js';
import { containsEmail } from '../src/util/pii.js';
import { decideRequirements, hasOpenRequirements, summarise, type RequirementFacts } from '../src/verify/requirements.js';
import type { EvidenceManifest } from '../src/verify/evidence.js';

const req = (constraint: Constraint | undefined, id = 'R-1'): Requirement => ({ id, text: 'a rule about the patch', source: 'the ticket', ...(constraint ? { constraint } : {}) });
const touched = (...paths: string[]) => paths.map((path) => ({ repo: 'api', path }));
const facts = (paths: string[], emailPaths: string[] = [], withPatch = true): RequirementFacts => ({
  planKind: 'chore',
  changed: touched(...paths),
  changedTests: [],
  r1Tests: [],
  unitsPassed: true,
  ...(withPatch ? { patch: { touched: touched(...paths), emailAdds: touched(...emailPaths) } } : {}),
});
const decide = (c: Constraint, f: RequirementFacts) => decideRequirements([req(c)], [], f).rows[0]!;

describe('constraints the plane proves from the patch', () => {
  it('no-change: proven when no file matches, violated and named when one does, proven on an empty diff', () => {
    const c: Constraint = { kind: 'no-change', paths: ['.github/**', '.env*'] };
    expect(decide(c, facts(['src/a.ts'])).status).toBe('proven-by-plane');
    const bad = decide(c, facts(['src/a.ts', '.github/workflows/ci.yml']));
    expect(bad.status).toBe('violated');
    expect(bad.files).toEqual(['.github/workflows/ci.yml']);
    expect(bad.reason).toContain('.github/workflows/ci.yml');
    expect(decide(c, facts([])).status).toBe('proven-by-plane');
  });

  it('only-change: proven when every file is inside the paths, violated for each one outside, proven on an empty diff', () => {
    const c: Constraint = { kind: 'only-change', paths: ['packages/ui/**'] };
    expect(decide(c, facts(['packages/ui/src/a.tsx'])).status).toBe('proven-by-plane');
    const bad = decide(c, facts(['packages/ui/src/a.tsx', 'apps/web/page.tsx', 'README.md']));
    expect(bad.status).toBe('violated');
    expect(bad.files).toEqual(['apps/web/page.tsx', 'README.md']);
    expect(decide(c, facts([])).status).toBe('proven-by-plane');
  });

  it('no-dependency-change: a manifest or a lock file breaks it, in any ecosystem', () => {
    const c: Constraint = { kind: 'no-dependency-change' };
    expect(decide(c, facts(['src/a.ts'])).status).toBe('proven-by-plane');
    expect(decide(c, facts(['src/a.ts', 'apps/web/package.json'])).files).toEqual(['apps/web/package.json']);
    expect(decide(c, facts(['requirements.txt', 'go.sum'])).status).toBe('violated');
    expect(decide(c, facts([])).status).toBe('proven-by-plane');
  });

  it('no-email-added: decided from the added lines, and the row never carries an address', () => {
    const c: Constraint = { kind: 'no-email-added' };
    expect(decide(c, facts(['src/a.ts'])).status).toBe('proven-by-plane');
    const bad = decide(c, facts(['src/a.ts', 'tests/seed.sql'], ['tests/seed.sql']));
    expect(bad.status).toBe('violated');
    expect(bad.files).toEqual(['tests/seed.sql']);
    expect(containsEmail(JSON.stringify(bad))).toBe(false);
    expect(decide(c, facts([])).status).toBe('proven-by-plane');
  });

  it('a deleted file still counts as touched, because the plane passes every path it saw', () => {
    expect(decide({ kind: 'no-change', paths: ['deploy/**'] }, facts(['deploy/run.sh'])).status).toBe('violated');
  });

  it('is not shown, and says why, when the plane could not read the patch', () => {
    const row = decide({ kind: 'no-change', paths: ['x'] }, facts([], [], false));
    expect(row.status).toBe('not-shown');
    expect(row.reason).toContain('could not read the patch');
  });

  it('a coder claim can neither prove a constraint nor outvote a violation', () => {
    const r = decideRequirements(
      [req({ kind: 'no-change', paths: ['deploy/**'] })],
      [
        { requirement: 'R-1', kind: 'diff', where: 'deploy/run.sh' },
        { requirement: 'R-1', kind: 'acceptance', where: 'all' },
      ],
      facts(['deploy/run.sh']),
    );
    expect(r.rows[0]!.status).toBe('violated');
  });

  it('a requirement without a constraint behaves exactly as before', () => {
    const r = decideRequirements([req(undefined)], [], facts(['src/a.ts']));
    expect(r.rows[0]).toMatchObject({ status: 'not-shown', reason: 'nothing maps to it' });
  });

  it('counts a proven constraint as shown and a violated one as open', () => {
    const r = decideRequirements([req({ kind: 'no-dependency-change' }, 'R-1'), req({ kind: 'no-change', paths: ['deploy/**'] }, 'R-2')], [], facts(['deploy/run.sh']));
    expect(r.rows.map((x) => x.status)).toEqual(['proven-by-plane', 'violated']);
    expect(summarise(r)).toEqual({ total: 2, shown: 1, changeMade: 0, open: ['R-2'] });
    expect(hasOpenRequirements(r)).toBe(true);
  });

  it('the plan schema accepts a constraint, rejects an unknown kind, and leaves it optional', () => {
    expect(RequirementSchema.parse({ id: 'R-1', text: 't', constraint: { kind: 'no-email-added' } }).constraint).toEqual({ kind: 'no-email-added' });
    expect(RequirementSchema.parse({ id: 'R-1', text: 't' }).constraint).toBeUndefined();
    expect(RequirementSchema.safeParse({ id: 'R-1', text: 't', constraint: { kind: 'run-this-shell', paths: ['x'] } }).success).toBe(false);
    expect(RequirementSchema.safeParse({ id: 'R-1', text: 't', constraint: { kind: 'no-change', paths: [] } }).success).toBe(false);
  });

  it('shows the words a reader needs and lists a violation under what to look at', () => {
    const requirements = decideRequirements([req({ kind: 'no-dependency-change' }, 'R-1'), req({ kind: 'no-change', paths: ['deploy/**'] }, 'R-2')], [], facts(['deploy/run.sh']));
    const evidence = { requirements } as unknown as EvidenceManifest;
    const review = { valid: false } as never;
    const table = requirementsSection(evidence, review).join('\n');
    expect(table).toContain('proven from the patch');
    expect(table).toContain('**violated**');
    const look = requirementsToLookAt(evidence, review).join('\n');
    expect(look).toContain('R-2');
    expect(look).not.toContain('R-1 (');
  });
});

describe('reading added emails from a real diff', () => {
  it('returns only paths, only for added lines, and skips removed ones', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cr-'));
    await git(dir, ['init', '-q', '-b', 'main']);
    await git(dir, ['config', 'user.email', 'test']);
    await git(dir, ['config', 'user.name', 'test']);
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'old.txt'), `contact: ${['ops', 'example.invalid'].join('@')}\n`);
    writeFileSync(join(dir, 'src', 'keep.txt'), 'one\n');
    await git(dir, ['add', '-A']);
    await git(dir, ['commit', '-q', '-m', 'base']);
    const base = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    writeFileSync(join(dir, 'src', 'old.txt'), 'contact removed\n');
    writeFileSync(join(dir, 'src', 'keep.txt'), `one\nwrite to ${['someone', 'example.invalid'].join('@')}\n`);
    writeFileSync(join(dir, 'src', 'new.txt'), 'no address here, only @decorator\n');
    await git(dir, ['add', '-A']);
    await git(dir, ['commit', '-q', '-m', 'change']);
    const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    expect(await pathsWithAddedEmail(dir, base, head, containsEmail)).toEqual(['src/keep.txt']);
    expect(await pathsWithAddedEmail(dir, base, base, containsEmail)).toEqual([]);
  });
});
