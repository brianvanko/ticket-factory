import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DockerRunner } from '../src/agents/docker-runner.js';
import { HandoffRunner } from '../src/agents/handoff-runner.js';
import { FACTORY_ROOT, ServiceMapSchema } from '../src/config.js';
import { assertQuarantineApart, liveCaseFiles, liveSealedDir, proposedDir } from '../src/sealed/paths.js';
import type { SandboxRequest, SandboxResult } from '../src/sandbox/launcher.js';
import { PLAN, makeWorld, sh } from './helpers.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

/**
 * A drafted sealed case waits in `sealed/proposed/<repo>/`. These tests pin the safety rule before any drafting exists: nothing in
 * the quarantine can run as a live case, reach an agent, or be mounted into a container.
 */

const MARK = 'DRAFT-MARK-5c1e77';
const LIVE_MARK = 'LIVE-MARK-90b2d4';

/** A world whose workspace has a live sealed case and a drafted one, each carrying a marker no other file has. */
function worldWithDrafts() {
  const w = makeWorld();
  const ws = join(w.dir, 'ws');
  w.ctx.paths.workspace = ws;
  w.ctx.paths.sealed = join(ws, 'sealed', 'cases');
  w.ctx.paths.sealedProposed = join(ws, 'sealed', 'proposed');
  mkdirSync(w.ctx.paths.sealed, { recursive: true });
  mkdirSync(join(w.ctx.paths.sealedProposed, 'api'), { recursive: true });
  writeFileSync(join(w.ctx.paths.sealed, '001.json'), JSON.stringify({ name: LIVE_MARK, steps: [{ target: 'api', path: '/x', expect: { status: 200 } }] }));
  writeFileSync(join(w.ctx.paths.sealedProposed, 'api', '01-orders.json'), JSON.stringify({ name: MARK, steps: [{ target: 'api', path: '/x', expect: { status: 200 } }] }));
  writeFileSync(join(w.ctx.paths.sealedProposed, 'api', 'INDEX.md'), `# ${MARK}\n`);
  return w;
}

describe('where drafted sealed cases wait', () => {
  it('puts the quarantine beside the live folders and never inside one', () => {
    const w = worldWithDrafts();
    expect(w.ctx.paths.sealedProposed).toBe(join(w.ctx.paths.workspace, 'sealed', 'proposed'));
    expect(proposedDir(w.ctx, 'api')).toBe(join(w.ctx.paths.sealedProposed, 'api'));
    expect(relative(w.ctx.paths.sealed, proposedDir(w.ctx, 'api')).startsWith('..')).toBe(true);
    expect(() => assertQuarantineApart(w.ctx, 'api')).not.toThrow();
  });

  it('refuses a repo name that is not a repo of the service map or not a safe folder name', () => {
    const w = worldWithDrafts();
    expect(() => proposedDir(w.ctx, 'nope')).toThrow(/unknown repo/);
    expect(() => proposedDir(w.ctx, '../api')).toThrow(/unknown repo/);
  });

  it('reserves the folder name "proposed" so a live folder can never be the quarantine', () => {
    const base = { path: '/x', service: 's', commands: { install: 'i', l0: 'a', l1: 'b', testFiles: 'c' } };
    const stack = (sealed: string) => ({ repos: { r: { ...base, stack: { dockerfile: 'd', imageEnv: 'E', l3: { profile: 'p', journeys: 'j' }, l4: { profile: 'full', journeys: 'l4', sealed } } } } });
    expect(ServiceMapSchema.safeParse(stack('cases')).success).toBe(true);
    const bad = ServiceMapSchema.safeParse(stack('proposed'));
    expect(bad.success).toBe(false);
    expect(JSON.stringify(bad.error?.issues)).toMatch(/quarantine/);
  });

  it('refuses to work when an override makes the live folder and the quarantine overlap', () => {
    const w = worldWithDrafts();
    w.ctx.paths.sealed = join(w.ctx.paths.sealedProposed, 'api');
    expect(() => assertQuarantineApart(w.ctx, 'api')).toThrow(/overlap/);
    w.ctx.paths.sealed = w.ctx.paths.sealedProposed;
    expect(() => assertQuarantineApart(w.ctx, 'api')).toThrow(/overlap/);
    w.ctx.paths.sealed = join(w.ctx.paths.workspace, 'sealed');
    expect(() => assertQuarantineApart(w.ctx, 'api')).toThrow(/overlap/);
  });
});

describe('a draft is never a live case', () => {
  it('lists only the top-level .json files of the live folder, which is what the plane runs', () => {
    const w = worldWithDrafts();
    expect(liveCaseFiles(liveSealedDir(w.ctx, 'api'))).toEqual(['001.json']);
    // Even the whole `sealed/` folder lists no case, because the drafts sit two levels down.
    expect(liveCaseFiles(join(w.ctx.paths.workspace, 'sealed'))).toEqual([]);
    expect(liveCaseFiles(join(w.dir, 'no-such-folder'))).toBeNull();
  });

  it('keeps the plane reading only that listing for the live folder (source check)', () => {
    // The plane's code now lives in plane.ts and the level modules next to it (the plane refactor), so the check reads all of them.
    const plane = [join('src', 'verify', 'plane.ts'), ...readdirSync(join(FACTORY_ROOT, 'src', 'verify', 'levels')).map((f) => join('src', 'verify', 'levels', f))]
      .map((f) => readFileSync(join(FACTORY_ROOT, f), 'utf8'))
      .join('\n');
    // The plane takes the sealed folder from the configuration and lists its top-level .json files. Nothing else names the quarantine.
    expect(plane).toMatch(/readdirSync\((this\.)?sealedDir\)\.filter\(\(f\) => f\.endsWith\('\.json'\)\)/);
    expect(plane).not.toMatch(/sealedProposed|sealed\/proposed|'proposed'/);
  });
});

/** Every source file an agent's workspace or prompt is built from. None may name the sealed folders. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? sources(p) : p.endsWith('.ts') ? [p] : [];
  });
}

describe('no agent can reach a sealed folder', () => {
  it('has no reference to the sealed or quarantine paths in the code that builds an agent workspace, memory or profile text', () => {
    const files = ['agents', 'sandbox', 'memory', 'profile', 'design', 'mcp', 'intake'].flatMap((d) => sources(join(FACTORY_ROOT, 'src', d)));
    const offenders = files.filter((f) => /paths\.sealed|sealedProposed|liveSealedDir|proposedDir|sealed\/proposed/.test(readFileSync(f, 'utf8')));
    expect(offenders.map((f) => relative(FACTORY_ROOT, f))).toEqual([]);
  });
});

interface Seen {
  paths: string[];
  contents: string;
  mounts: string[];
  workspace: string;
}

/** A sandbox that never starts a container and records everything the agent could have seen: the whole workspace tree and mounts. */
function recordingSandbox(): { seen: Seen[]; ensureInfra: () => Promise<void>; launch: (req: SandboxRequest) => Promise<SandboxResult> } {
  const seen: Seen[] = [];
  const walk = (dir: string, out: Seen): void => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      out.paths.push(relative(out.workspace, p));
      if (f === '.git') continue;
      if (statSync(p).isDirectory()) walk(p, out);
      else out.contents += readFileSync(p, 'utf8');
    }
  };
  return {
    seen,
    ensureInfra: async () => undefined,
    launch: async (req: SandboxRequest): Promise<SandboxResult> => {
      const entry: Seen = { paths: [], contents: '', mounts: [req.workspace, ...(req.readOnlyMounts ?? []).map((m) => m.host)], workspace: req.workspace };
      walk(req.workspace, entry);
      seen.push(entry);
      return { exitCode: 0, timedOut: false, durationMs: 1, read: async (p: string) => (existsSync(join(req.workspace, p)) ? readFileSync(join(req.workspace, p), 'utf8') : null), post: async () => ({ code: 0, stdout: '' }), dispose: async () => undefined };
    },
  };
}

const savedKey = process.env.ANTHROPIC_API_KEY;
beforeEach(() => {
  process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
});
afterEach(() => {
  if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = savedKey;
});

describe('what each agent role is given', () => {
  it('shows no role a sealed file, a sealed path, a draft or a live case, in either runner', async () => {
    const w = worldWithDrafts();
    const sha = sh(w.repos.api, 'git', ['rev-parse', 'HEAD']).trim();
    const repo = { name: 'api', source: w.repos.api, sha };
    const ticket = { id: 'T-1', title: 'Order total is wrong', description: 'The page shows $1.30.', kind: 'bug', labels: [] } as never;
    const sb = recordingSandbox();
    const runner = new DockerRunner(w.ctx);
    (runner as unknown as { sandbox: unknown }).sandbox = sb;
    await runner.plan({ ticket, repos: [repo], model: 'm' });
    await runner.code({ ticket, plan: PLAN as never, task: { name: 'api', task: 't', criteria: [] } as never, target: repo, context: [], round: 0, model: 'm' });
    await runner.review({ ticket, plan: PLAN as never, diffs: [], repos: [repo], evidence: {} as never, model: 'm' });
    await runner.explore({ tickets: [ticket], repos: [repo], model: 'm' });
    await runner.discover({ repo, model: 'm', known: 'k' });
    expect(sb.seen).toHaveLength(5);
    for (const s of sb.seen) {
      expect(s.paths.filter((p) => /sealed|proposed/i.test(p))).toEqual([]);
      expect(s.contents).not.toContain(MARK);
      expect(s.contents).not.toContain(LIVE_MARK);
      expect(s.contents).not.toContain(w.ctx.paths.sealedProposed);
      expect(s.contents).not.toContain(w.ctx.paths.sealed);
      // The only things mounted are the agent's own workspace (nothing from the workspace folder of sealed cases).
      expect(s.mounts.filter((m) => m.includes(join(w.ctx.paths.workspace, 'sealed')))).toEqual([]);
    }

    // The handoff runner hands a person a folder of its own and nothing else.
    const dir = mkdtempSync(join(tmpdir(), 'factory-sealed-handoff-'));
    mkdirSync(join(dir, '02-discoverer-api', 'out'), { recursive: true });
    writeFileSync(join(dir, '02-discoverer-api', 'DONE'), '');
    await new HandoffRunner(w.ctx, dir).discover({ repo, model: 'm', known: 'k' });
    const handed = readdirSync(join(dir, '02-discoverer-api'), { recursive: true }).map(String).filter((p) => !p.startsWith('repos/'));
    expect(handed.filter((p) => /sealed|proposed/i.test(p))).toEqual([]);
    const brief = readFileSync(join(dir, '02-discoverer-api', 'out', 'brief.md'), 'utf8');
    expect(brief).not.toContain(MARK);
    expect(brief).not.toContain(w.ctx.paths.sealedProposed);
  });
});
