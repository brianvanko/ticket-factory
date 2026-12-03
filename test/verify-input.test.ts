import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEMO_WORKSPACE, loadContext } from '../src/config.js';
import { EventLog } from '../src/log/eventlog.js';
import { pinBases, parseRepoSpecs, requestFromFiles, verifyInputFromFiles } from '../src/verify-input.js';
import { assembleKit } from '../src/wiring.js';

const dir = mkdtempSync(join(tmpdir(), 'verify-input-'));
const write = (name: string, body: unknown): string => {
  const p = join(dir, name);
  writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body));
  return p;
};
const ctx = () => loadContext({ workspace: DEMO_WORKSPACE, state: mkdtempSync(join(tmpdir(), 'verify-input-state-')) });

describe('--repo specs', () => {
  it('reads name=<base>..<head>, with names that may hold digits, dashes and underscores', () => {
    expect(parseRepoSpecs(['my-app_2=abcdef1..0123456789abcdef0123456789abcdef01234567'])).toEqual([
      { name: 'my-app_2', baseSha: 'abcdef1', headSha: '0123456789abcdef0123456789abcdef01234567' },
    ]);
    expect(parseRepoSpecs([])).toEqual([]);
  });

  it('refuses anything else and names the offending text', () => {
    for (const bad of ['x', 'a=abc..def', 'a=ABCDEF1..abcdef2', 'a b=abcdef1..abcdef2', 'a=abcdef1...abcdef2', 'a=abcdef1..abcdef2 ']) {
      expect(() => parseRepoSpecs(['a=abcdef1..abcdef2', bad])).toThrow(`--repo must look like name=<base-sha>..<head-sha>, got ${bad}`);
    }
  });
});

describe('the request a file describes', () => {
  it('rejects a request file that is not JSON or not a request', () => {
    expect(() => requestFromFiles({ requestFile: write('bad.json', '{ nope'), repoSpecs: [] })).toThrow(/JSON/);
    expect(() => requestFromFiles({ requestFile: write('thin.json', { ticket: 'T-1' }), repoSpecs: [] })).toThrow();
  });

  it('judges the --repo rows before it reads the plan file', () => {
    expect(() => requestFromFiles({ planFile: join(dir, 'does-not-exist.json'), repoSpecs: ['broken'] })).toThrow(/--repo must look like/);
    expect(() => requestFromFiles({ planFile: join(dir, 'does-not-exist.json'), repoSpecs: [] })).toThrow(/ENOENT/);
  });
});

describe('pinning bases', () => {
  const c = ctx();
  const repos = Object.keys(c.serviceMap.repos);

  it('takes the base the request names and asks the code host only for the rest', async () => {
    const asked: string[] = [];
    const host = { headSha: async (repo: string, branch: string) => { asked.push(`${repo}@${branch}`); return `head-of-${repo}`; } };
    const named = repos[0]!;
    const req = { ticket: 'T-1', repos: [{ name: named, baseSha: 'abcdef1', headSha: 'abcdef2' }] } as never;
    const pinned = await pinBases(c, host, req);
    expect(pinned[named]).toBe('abcdef1');
    expect(asked.some((a) => a.startsWith(`${named}@`))).toBe(false);
    for (const r of repos.slice(1)) expect(pinned[r]).toBe(`head-of-${r}`);
    expect(Object.keys(pinned).sort()).toEqual([...repos].sort());
  });

  it('asks the code host for every repo when the request names none', async () => {
    const host = { headSha: async (repo: string) => `head-of-${repo}` };
    const pinned = await pinBases(c, host, { ticket: 'T-1', repos: [] } as never);
    expect(Object.values(pinned)).toEqual(repos.map((r) => `head-of-${r}`));
  });
});

describe('verify input from files', () => {
  it('stops at the code host when it cannot pin a base, before building anything', async () => {
    const c = ctx();
    const host = { headSha: async () => { throw new Error('code host unreachable'); } };
    const plan = write('p.json', { ticket: 'T-1' });
    await expect(verifyInputFromFiles(c, host, { planFile: plan, repoSpecs: [] })).rejects.toThrow();
  });
});

describe('the kit', () => {
  it('builds the tracker once, on first use, and one verifier for everything', () => {
    const c = ctx();
    const kit = assembleKit(c, { ticketsDir: join(dir, 'tickets') });
    expect(kit.tracker()).toBe(kit.tracker());
    const log = new EventLog(join(c.paths.state, 'events.db'));
    const deps = kit.republishDeps(log);
    expect(deps.verifier).toBe(kit.verifier);
    expect(deps.staging).toBe(kit.staging);
    expect(deps.codehost).toBe(kit.codehost);
    expect(deps.tracker).toBe(kit.tracker());
    expect(deps.outDir('T-9')).toMatch(new RegExp(`runs.T-9.republish-\\d+$`));
  });

  it('fails when it is assembled, not later, if the code host cannot be built', () => {
    const c = ctx();
    c.config.adapters.codehost = 'github';
    const saved = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    try {
      expect(() => assembleKit(c, { ticketsDir: dir })).toThrow(/github/i);
    } finally {
      if (saved !== undefined) process.env.GITHUB_TOKEN = saved;
    }
  });
});
