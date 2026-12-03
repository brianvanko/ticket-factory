import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { caseFiles, checkAcceptance, featureReady, scaffoldAcceptance, TYPICAL_FEATURE_USD } from '../src/acceptance.js';
import type { LoadedProfile } from '../src/profile/load.js';
import { makeWorld } from './helpers.js';

const profile = (probes: string[], routes: string[] = []): LoadedProfile =>
  ({
    profile: { probes: Object.fromEntries(probes.map((p) => [p, { description: 'x', service: 'db', sql: 'select 1' }])) },
    features: routes.length ? [{ name: 'orders', summary: 's', routes, howToReach: 'h', journeys: [], probes: [], gotchas: [] }] : [],
    unmapped: [],
  }) as unknown as LoadedProfile;

function setup(opts: { probes?: string[]; routes?: string[] } = {}) {
  const w = makeWorld();
  const workspace = mkdtempSync(join(tmpdir(), 'acc-'));
  const ctx = { serviceMap: w.ctx.serviceMap, config: structuredClone(w.ctx.config), paths: { workspace } };
  const profileFor = () => profile(opts.probes ?? ['invoice-count'], opts.routes ?? []);
  const dir = join(workspace, 'acceptance', 'FEAT-9');
  const put = (name: string, body: unknown) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
  };
  return { ctx, workspace, dir, put, profileFor, repos: Object.keys(ctx.serviceMap.repos) };
}

const good = { name: 'A customer sees the total', steps: [{ target: 'api', path: '/orders/1', expect: { status: 200, bodyContains: ['total'] } }] };

describe('factory acceptance new', () => {
  it('writes templates and notes, and never a live case', () => {
    const s = setup();
    const made = scaffoldAcceptance({ workspace: s.workspace, ticket: 'FEAT-9', services: ['api', 'web'], repos: s.repos });
    expect(made.map((f) => f.split('/').pop())).toEqual(['README.md', '001.json.example', '002.json.example', '003.json.example']);
    expect(caseFiles(s.dir)).toEqual([]);
    expect(readFileSync(join(s.dir, 'README.md'), 'utf8')).toContain('NOT read');
  });

  it('writes templates that become valid cases once the owner renames them and gives them a real name', () => {
    const s = setup();
    scaffoldAcceptance({ workspace: s.workspace, ticket: 'FEAT-9', services: ['api', 'web'], repos: s.repos });
    for (const n of ['001', '002', '003']) {
      const text = readFileSync(join(s.dir, `${n}.json.example`), 'utf8').replace(/EXAMPLE[^:]*:/, 'Owner case:');
      writeFileSync(join(s.dir, `${n}.json`), text);
    }
    const r = checkAcceptance(s.ctx, 'FEAT-9', s.profileFor);
    expect(r.problems).toEqual([]);
    expect(r.cases).toBe(3);
  });

  it('flags a template that was renamed but not edited', () => {
    const s = setup();
    scaffoldAcceptance({ workspace: s.workspace, ticket: 'FEAT-9', services: ['api', 'web'], repos: s.repos });
    copyFileSync(join(s.dir, '001.json.example'), join(s.dir, '001.json'));
    expect(checkAcceptance(s.ctx, 'FEAT-9', s.profileFor).problems.join('\n')).toContain('unedited template');
  });

  it('refuses to overwrite anything and writes nothing in that case', () => {
    const s = setup();
    s.put('README.md', 'mine');
    expect(() => scaffoldAcceptance({ workspace: s.workspace, ticket: 'FEAT-9', services: ['api'], repos: s.repos })).toThrow(/already has README.md/);
    expect(readdirSync(s.dir)).toEqual(['README.md']);
    expect(readFileSync(join(s.dir, 'README.md'), 'utf8')).toBe('mine');
  });

  it("puts the explorer's notes in a markdown file only, one line each, with email addresses removed", () => {
    const s = setup();
    scaffoldAcceptance({ workspace: s.workspace, ticket: 'FEAT-9', services: ['api'], repos: s.repos, candidates: [{ heading: 'Open questions', lines: ['Should it email pat@example.com\nor not?'] }] });
    const md = readFileSync(join(s.dir, 'CANDIDATES.md'), 'utf8');
    expect(md).toContain('NOT acceptance cases');
    expect(md).toContain('[email removed]');
    expect(md).not.toContain('pat@example.com');
    expect(caseFiles(s.dir)).toEqual([]);
  });

  it('refuses a ticket id that could leave the acceptance folder', () => {
    const s = setup();
    expect(() => scaffoldAcceptance({ workspace: s.workspace, ticket: '../x', services: [], repos: [] })).toThrow(/not a ticket id/);
    expect(existsSync(join(s.workspace, 'acceptance'))).toBe(false);
  });
});

describe('factory acceptance check', () => {
  it('passes a sound case', () => {
    const s = setup();
    s.put('001.json', good);
    const r = checkAcceptance(s.ctx, 'FEAT-9', s.profileFor);
    expect(r).toMatchObject({ cases: 1, problems: [] });
  });

  it('says what to do when there is no folder, and when the folder holds only templates', () => {
    const s = setup();
    expect(checkAcceptance(s.ctx, 'FEAT-9', s.profileFor).problems[0]).toContain('factory acceptance new FEAT-9');
    s.put('001.json.example', good);
    const r = checkAcceptance(s.ctx, 'FEAT-9', s.profileFor);
    expect(r.problems.join('\n')).toContain('no cases');
    expect(r.warnings.join('\n')).toContain('templates not used');
  });

  it('reports a file that is not JSON and one that is not a case, naming the file', () => {
    const s = setup();
    s.put('001.json', '{ nope');
    s.put('002.json', { name: 'x', steps: [] });
    s.put('003.json', { name: 'y', steps: [{ target: 'api', path: '/x', expect: { status: 200 }, evaluate: 'fetch()' }] });
    const p = checkAcceptance(s.ctx, 'FEAT-9', s.profileFor).problems;
    expect(p.some((x) => x.startsWith('001.json: not valid JSON'))).toBe(true);
    expect(p.some((x) => x.startsWith('002.json: not a readable case'))).toBe(true);
    expect(p.some((x) => x.startsWith('003.json: not a readable case'))).toBe(true);
  });

  it('flags a case that asserts nothing, and warns about one that only checks a status', () => {
    const s = setup();
    s.put('001.json', { name: 'empty', steps: [{ target: 'api', path: '/x', expect: {} }] });
    s.put('002.json', { name: 'status only', steps: [{ target: 'api', path: '/x', expect: { status: 200 } }] });
    const r = checkAcceptance(s.ctx, 'FEAT-9', s.profileFor);
    expect(r.problems.join('\n')).toContain('001.json: asserts nothing');
    expect(r.problems.join('\n')).not.toContain('002.json');
    expect(r.warnings.join('\n')).toContain('002.json: only checks status codes');
  });

  it('flags a service the service map does not run and a probe no profile defines', () => {
    const s = setup({ probes: ['invoice-count'] });
    s.put('001.json', { name: 'a', steps: [{ target: 'billing', path: '/x', expect: { status: 200 } }] });
    s.put('002.json', { name: 'b', steps: [{ probe: 'no-such-probe', expect: { count: 1 } }] });
    const p = checkAcceptance(s.ctx, 'FEAT-9', s.profileFor).problems.join('\n');
    expect(p).toContain('service "billing" is not one the service map runs');
    expect(p).toContain('probe "no-such-probe" is not defined');
  });

  it('only warns about a path no feature documents, since a new feature adds a route', () => {
    const s = setup({ routes: ['GET /orders/{id}'] });
    s.put('001.json', { name: 'a', steps: [{ target: 'api', path: '/orders/7', expect: { status: 200, bodyContains: ['x'] } }] });
    s.put('002.json', { name: 'b', steps: [{ target: 'api', path: '/invoices/7', expect: { status: 200, bodyContains: ['x'] } }] });
    const r = checkAcceptance(s.ctx, 'FEAT-9', s.profileFor);
    expect(r.problems).toEqual([]);
    expect(r.warnings.some((w) => w.includes('/invoices/7'))).toBe(true);
    expect(r.warnings.some((w) => w.includes('/orders/7'))).toBe(false);
  });

  it('refuses an email address in a case, without repeating it', () => {
    const s = setup();
    s.put('001.json', { ...good, name: 'mail pat@example.com' });
    const p = checkAcceptance(s.ctx, 'FEAT-9', s.profileFor).problems.join('\n');
    expect(p).toContain('email address');
    expect(p).not.toContain('pat@example.com');
  });

  it('checks overlay folders against the repos of the service map', () => {
    const s = setup();
    s.put('001.json', good);
    mkdirSync(join(s.dir, 'overlay', 'api'), { recursive: true });
    writeFileSync(join(s.dir, 'overlay', 'api', 'x.spec.ts'), 'x');
    mkdirSync(join(s.dir, 'overlay', 'ghost'), { recursive: true });
    mkdirSync(join(s.dir, 'overlay', 'web'), { recursive: true });
    const r = checkAcceptance(s.ctx, 'FEAT-9', s.profileFor);
    expect(r.overlays).toEqual(['api']);
    expect(r.problems.join('\n')).toContain('overlay/ghost');
    expect(r.problems.join('\n')).toContain('overlay/web: is empty');
  });

  it('accepts overlay tests alone as the cases', () => {
    const s = setup();
    mkdirSync(join(s.dir, 'overlay', 'api'), { recursive: true });
    writeFileSync(join(s.dir, 'overlay', 'api', 'x.spec.ts'), 'x');
    expect(checkAcceptance(s.ctx, 'FEAT-9', s.profileFor)).toMatchObject({ cases: 0, overlays: ['api'], problems: [] });
  });
});

describe('factory feature-ready', () => {
  const feature = { title: 'Invoice download', description: 'A signed-in customer can download an invoice for any of their orders as a PDF from the order page.', kind: 'feature' };

  it('is ready when text, cases, profiles and budget are in place', () => {
    const s = setup();
    s.put('001.json', good);
    s.ctx.config.budgets.perTicketUsd = 6;
    const lines = featureReady({ ctx: s.ctx, ticket: 'FEAT-9', found: feature, profileFor: s.profileFor });
    expect(lines.filter((l) => !l.ok)).toEqual([]);
  });

  it('names each thing that is missing, in plain words', () => {
    const s = setup();
    s.ctx.config.budgets.perTicketUsd = 2;
    const lines = featureReady({ ctx: s.ctx, ticket: 'FEAT-9', found: { title: 't', description: 'short', kind: 'bug' }, profileFor: () => undefined });
    const bad = Object.fromEntries(lines.filter((l) => !l.ok).map((l) => [l.label, l.detail]));
    for (const label of ['acceptance cases', 'budget', 'ticket kind', 'ticket text']) expect(Object.keys(bad)).toContain(label);
    expect(bad.budget).toContain(`--budget ${TYPICAL_FEATURE_USD * 2}`);
    expect(bad['acceptance cases']).toContain('factory acceptance new FEAT-9');
  });

  it('says the ticket was not found, and shows what past tickets cost when there is a history', () => {
    const s = setup();
    s.ctx.config.budgets.perTicketUsd = 5;
    const lines = featureReady({ ctx: s.ctx, ticket: 'FEAT-9', pastSpendUsd: [0, 0.5, 1, 4.2], profileFor: s.profileFor });
    expect(lines[0]).toMatchObject({ label: 'ticket', ok: false });
    expect(lines.find((l) => l.label === 'budget')!.detail).toContain('$4.20 at most');
  });
});

describe('factory feature-ready: verification profiles', () => {
  const feature = { title: 'Invoice download', description: 'A signed-in customer can download an invoice for any of their orders as a PDF from the order page.', kind: 'feature' };
  const withStacks = (uiRepos: string[]) => {
    const s = setup();
    s.put('001.json', good);
    s.ctx.config.budgets.perTicketUsd = 6;
    for (const [name, repo] of Object.entries(s.ctx.serviceMap.repos)) {
      repo.stack = { ...(repo.stack ?? {}), l3: uiRepos.includes(name) ? { profile: name, journeys: `l3-${name}` } : undefined } as never;
    }
    return s;
  };
  const profileLine = (s: ReturnType<typeof setup>, found: { title: string; description: string; kind: string }) =>
    featureReady({ ctx: s.ctx, ticket: 'FEAT-9', found, profileFor: () => undefined }).find((l) => l.label === 'verification profiles')!;

  it('does not ask for a profile for a repo with no UI journeys', () => {
    const line = profileLine(withStacks([]), feature);
    expect(line.ok).toBe(true);
    expect(line.detail).toContain('needs none');
  });

  it('asks for one when the repo has level 3 journeys, or the ticket is a UI ticket', () => {
    const names = Object.keys(setup().ctx.serviceMap.repos);
    const bad = profileLine(withStacks([names[0]!]), feature);
    expect(bad.ok).toBe(false);
    expect(bad.detail).toContain(names[0]!);
    expect(profileLine(withStacks([]), { ...feature, kind: 'ui' }).ok).toBe(false);
  });
});
