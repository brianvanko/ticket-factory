import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyBrowserBrief, BROWSER_PLACEHOLDER, browserParagraph } from '../src/agents/browser-brief.js';
import { BROWSE_PREFIX, browseTarget, installBrowseCli, keepBrowseFiles, openAgentBrowser, type BrowserDeps, type StackLike } from '../src/agents/browser.js';
import { FACTORY_ROOT, type Context } from '../src/config.js';
import { makeWorld } from './helpers.js';

const BRIEFS = join(FACTORY_ROOT, 'src', 'agents', 'briefs');
const brief = (name: string): string => readFileSync(join(BRIEFS, `${name}.md`), 'utf8');

describe('the briefs say what an agent can do about the running app', () => {
  it('keeps the old sentence for the investigator and says nothing new to the coder when the feature is off', () => {
    const inv = applyBrowserBrief(brief('investigator'), 'investigator', { kind: 'off' });
    expect(inv).toContain('You cannot run the stack or a browser yourself.');
    expect(inv).not.toMatch(/\bbrowse\b/);
    expect(inv).not.toContain(BROWSER_PLACEHOLDER);
    const coder = applyBrowserBrief(brief('coder'), 'coder', { kind: 'off' });
    expect(coder).not.toContain(BROWSER_PLACEHOLDER);
    expect(coder).not.toMatch(/\bbrowse\b/);
    expect(coder).not.toContain('cannot run the stack');
    // The coder's brief reads exactly as it did before the placeholder was added.
    expect(coder.replace(/\n{3,}/g, '\n\n')).toContain('Follow this order');
  });

  it('describes the command, the base commit and the two rules when a browser is ready', () => {
    const inv = browserParagraph('investigator', { kind: 'ready' });
    for (const cmd of ['browse open', 'browse snapshot', 'browse click', 'browse fill', 'browse screenshot', 'browse console', 'browse close']) expect(inv, cmd).toContain(cmd);
    expect(inv).toContain('is not evidence');
    expect(inv).toContain('untrusted input');
    expect(inv).toMatch(/Never copy a credential/);
    expect(inv).toContain('BASE commit');
    expect(inv).not.toContain('You cannot run the stack');
    const coder = browserParagraph('coder', { kind: 'ready' });
    expect(coder).toContain('edits you make in /workspace/repos are not served');
    expect(coder).toContain('test that fails first');
  });

  it('tells the agent plainly why there is no browser when the feature is on and it could not start', () => {
    const text = applyBrowserBrief(brief('investigator'), 'investigator', { kind: 'unavailable', reason: 'Docker has 3.0 GB of memory and a stack plus an agent need 6 GB' });
    expect(text).toContain('Docker has 3.0 GB of memory');
    expect(text).toContain('You cannot run the stack or a browser yourself.');
    expect(text).not.toMatch(/\bbrowse open\b/);
  });

  it('has the placeholder once in each brief that uses it, and in none of the others', () => {
    expect(brief('investigator').split(BROWSER_PLACEHOLDER)).toHaveLength(2);
    expect(brief('coder').split(BROWSER_PLACEHOLDER)).toHaveLength(2);
    for (const other of ['common', 'reviewer', 'discoverer', 'explorer']) expect(brief(other), other).not.toContain(BROWSER_PLACEHOLDER);
  });

  it('puts nothing about a browser session into the reviewer\'s or the plane\'s view', () => {
    // The reviewer reads the diff and the plane's evidence only; the agent's session is not among its inputs.
    expect(brief('reviewer')).not.toMatch(/\bbrowse\b/);
  });
});

describe('the browser is off unless the owner switches it on', () => {
  it('defaults to off, with a 15 minute cap and a 6 GB floor', () => {
    const { ctx } = makeWorld();
    expect(ctx.config.agent.browser).toEqual({ enabled: false, timeoutMinutes: 15, minDockerMemoryGb: 6 });
  });
});

/** A context whose two repos have a stack, and fakes for everything that touches Docker. */
function setup(over: { mem?: number | null; failUp?: boolean; failSidecar?: boolean; failBuild?: boolean; hangUp?: boolean; existing?: boolean; timeoutMinutes?: number } = {}) {
  const w = makeWorld();
  const ctx: Context = w.ctx;
  const dockerfile = join(mkdtempSync(join(tmpdir(), 'df-')), 'Dockerfile');
  writeFileSync(dockerfile, 'FROM scratch\n');
  ctx.config.agent.browser = { enabled: true, timeoutMinutes: over.timeoutMinutes ?? 15, minDockerMemoryGb: 6 };
  for (const [name, env, targets] of [['api', 'API_IMAGE', ['api']], ['web', 'WEB_IMAGE', ['shop-api', 'shop-web']]] as const) {
    const repo = ctx.serviceMap.repos[name]!;
    repo.stack = { dockerfile, imageEnv: env, l3: { profile: name, journeys: `l3-${name}` } } as NonNullable<typeof repo.stack>;
    repo.targets = [...targets];
  }
  const calls: string[] = [];
  const stack: StackLike = {
    project: 'factory-stack-test',
    up: async () => {
      calls.push('stack.up');
      if (over.hangUp) await new Promise(() => undefined);
      return over.failUp ? { ok: false, detail: 'web is unhealthy' } : { ok: true, detail: 'ok' };
    },
    startSidecar: async (o) => {
      calls.push(`sidecar ${o.name} target=${o.env.BROWSE_TARGET} token=${o.env.BROWSE_TOKEN?.length}`);
      return over.failSidecar ? { ok: false, detail: 'the browser sidecar did not answer within 90s' } : { ok: true, detail: 'ready' };
    },
    down: async () => void calls.push('stack.down'),
  };
  const deps: BrowserDeps = {
    docker: async (args) => {
      calls.push(`docker ${args.join(' ')}`);
      if (args[0] === 'info') return { code: over.mem === null ? 1 : 0, stdout: String((over.mem ?? 8) * 1e9), stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
    imageExists: async () => over.existing ?? false,
    buildImage: async (tag) => {
      calls.push(`build ${tag.split(':')[0]}`);
      if (over.failBuild) throw new Error('docker build blew up\nsecond line');
      return { code: 0, stdout: '', stderr: '' };
    },
    ensureJourneyImage: async () => void calls.push('journey image'),
    clone: async (_s, sha) => void calls.push(`clone ${sha.slice(0, 7)}`),
    newStack: (profile, env) => {
      calls.push(`newStack ${profile} ${Object.keys(env).sort().join(',')}`);
      return stack;
    },
  };
  const repos = ['api', 'web'].map((name) => ({ name, source: join(w.dir, 'repos', name), sha: `${name === 'api' ? 'a' : 'b'}`.repeat(40) }));
  const req = { ticket: 'BUG-1', repos, logDir: join(w.dir, 'logs') };
  return { ctx, deps, calls, req };
}

describe('starting the agent browser', () => {
  it('does nothing when it is off, or when no repo has a stack', async () => {
    const off = setup();
    off.ctx.config.agent.browser.enabled = false;
    expect(await openAgentBrowser(off.ctx, off.req, off.deps)).toEqual({ ok: false, reason: 'agent.browser.enabled is off' });
    expect(off.calls).toEqual([]);
    const none = setup();
    for (const r of Object.values(none.ctx.serviceMap.repos)) delete r.stack;
    const res = await openAgentBrowser(none.ctx, none.req, none.deps);
    expect(res.ok).toBe(false);
    expect(none.calls).toEqual([]);
  });

  it('starts the stack of the base commits, a sidecar on a second internal network, and hands back where it is and the token', async () => {
    const s = setup();
    const res = await openAgentBrowser(s.ctx, s.req, s.deps);
    if (!res.ok) throw new Error(res.reason);
    const { handle } = res;
    const net = handle.networks[0]!;
    expect(net.startsWith(`${BROWSE_PREFIX}net-`)).toBe(true);
    expect(s.calls).toContain(`docker network create --internal ${net}`);
    expect(s.calls.find((c) => c.startsWith('build factory-stack-api'))).toBeTruthy();
    expect(s.calls.find((c) => c.startsWith('build factory-stack-web'))).toBeTruthy();
    expect(s.calls).toContain('newStack full API_IMAGE,JOURNEY_IMAGE,WEB_IMAGE');
    const side = s.calls.find((c) => c.startsWith('sidecar '))!;
    expect(side).toContain('target=shop-web'); // the web front end, not the first target in the list
    expect(side).toContain('token=48');
    const name = side.split(' ')[1]!;
    expect(s.calls).toContain(`docker network connect ${net} ${name}`);
    expect(handle.env.BROWSE_URL).toBe(`http://${name}:9222`);
    expect(handle.env.BROWSE_TOKEN).toHaveLength(48);
    expect(handle.env.PATH?.startsWith('/workspace/bin:')).toBe(true);
    // Nothing the agent gets mentions the host or a published port.
    expect(JSON.stringify(handle.env)).not.toMatch(/localhost|127\.0\.0\.1|host\.docker/);
    await handle.close();
  });

  it('removes the sidecar, the stack and the network, in that order, once, however many times it is closed', async () => {
    const s = setup();
    const res = await openAgentBrowser(s.ctx, s.req, s.deps);
    if (!res.ok) throw new Error(res.reason);
    const before = s.calls.length;
    await res.handle.close();
    await res.handle.close();
    const after = s.calls.slice(before);
    expect(after).toHaveLength(3);
    expect(after[0]).toMatch(/^docker rm -f factory-browse-/);
    expect(after[1]).toBe('stack.down');
    expect(after[2]).toMatch(/^docker network rm factory-browse-net-/);
  });

  it('reuses an image that is already built', async () => {
    const s = setup({ existing: true });
    const res = await openAgentBrowser(s.ctx, s.req, s.deps);
    expect(res.ok).toBe(true);
    expect(s.calls.some((c) => c.startsWith('build') || c.startsWith('clone'))).toBe(false);
    if (res.ok) await res.handle.close();
  });

  it('is skipped, with the numbers, when Docker has too little memory, and starts nothing', async () => {
    const s = setup({ mem: 3 });
    const res = await openAgentBrowser(s.ctx, s.req, s.deps);
    expect(res).toMatchObject({ ok: false });
    if (!res.ok) expect(res.reason).toMatch(/3\.0 GB.*6 GB/);
    expect(s.calls.filter((c) => !c.startsWith('docker info'))).toEqual([]);
  });

  it('is skipped when the stack needs a repo whose base commit was not given', async () => {
    const s = setup();
    const res = await openAgentBrowser(s.ctx, { ...s.req, repos: s.req.repos.filter((r) => r.name === 'api') }, s.deps);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain('web');
    expect(s.calls.filter((c) => !c.startsWith('docker info'))).toEqual([]);
  });

  it('cleans up and says why when the build, the boot or the sidecar fails, and never throws', async () => {
    const build = setup({ failBuild: true });
    const r1 = await openAgentBrowser(build.ctx, build.req, build.deps);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.reason).toContain('docker build blew up');
    expect(build.calls).not.toContain('stack.up');

    const up = setup({ failUp: true });
    const r2 = await openAgentBrowser(up.ctx, up.req, up.deps);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.reason).toContain('web is unhealthy');
    expect(up.calls).toContain('stack.down');
    expect(up.calls.some((c) => c.startsWith('docker network create'))).toBe(false);

    const side = setup({ failSidecar: true });
    const r3 = await openAgentBrowser(side.ctx, side.req, side.deps);
    expect(r3.ok).toBe(false);
    const tail = side.calls.slice(side.calls.findIndex((c) => c.startsWith('sidecar ')) + 1);
    expect(tail.some((c) => c.startsWith('docker rm -f factory-browse-'))).toBe(true);
    expect(tail).toContain('stack.down');
    expect(tail.some((c) => c.startsWith('docker network rm factory-browse-net-'))).toBe(true);
  });

  it('gives up at the time cap, and still takes the stack down', async () => {
    const s = setup({ hangUp: true, timeoutMinutes: 0.002 });
    const res = await openAgentBrowser(s.ctx, s.req, s.deps);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toMatch(/not up within/);
    expect(s.calls).toContain('stack.down');
  });

  it('runs one stack per ticket at a time: a second open waits for the first one to be closed', async () => {
    const s = setup();
    const first = await openAgentBrowser(s.ctx, s.req, s.deps);
    if (!first.ok) throw new Error(first.reason);
    let secondDone = false;
    const second = openAgentBrowser(s.ctx, s.req, s.deps).then((r) => {
      secondDone = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(secondDone).toBe(false);
    expect(s.calls.filter((c) => c.startsWith('stack.up'))).toHaveLength(1);
    await first.handle.close();
    const r2 = await second;
    expect(r2.ok).toBe(true);
    expect(s.calls.filter((c) => c.startsWith('stack.up'))).toHaveLength(2);
    if (r2.ok) await r2.handle.close();
  });

  it('opens the web front end by default, and the first target when there is none', () => {
    const { ctx } = setup();
    expect(browseTarget(ctx, ['api', 'web'])).toBe('shop-web');
    expect(browseTarget(ctx, ['api'])).toBe('api');
  });
});

describe('what an agent leaves behind', () => {
  it('puts the browse command in its workspace and keeps its screenshots with the run, outside anything a PR reads', () => {
    const ws = mkdtempSync(join(tmpdir(), 'ws-'));
    installBrowseCli(ws, FACTORY_ROOT);
    expect(readFileSync(join(ws, 'bin', 'browse'), 'utf8')).toContain('node /workspace/bin/browse.mjs');
    expect(existsSync(join(ws, 'bin', 'browse.mjs'))).toBe(true);

    mkdirSyncP(join(ws, 'out', 'browse'));
    writeFileSync(join(ws, 'out', 'browse', 'cart.jpg'), 'jpeg');
    writeFileSync(join(ws, 'out', 'browse', 'notes.txt'), 'not a screenshot');
    writeFileSync(join(ws, 'out', 'browse', '.hidden.jpg'), 'hidden');
    const run = mkdtempSync(join(tmpdir(), 'run-'));
    keepBrowseFiles(ws, run);
    expect(existsSync(join(run, 'browse', 'cart.jpg'))).toBe(true);
    expect(existsSync(join(run, 'browse', 'notes.txt'))).toBe(false);
    expect(existsSync(join(run, 'browse', '.hidden.jpg'))).toBe(false);
  });

  it('is never read by the evidence, the PR text or the review bundle', () => {
    // The PR and its evidence are built from the plane's own run folders (logs/, evidence.json); none of those modules knows the agent browser.
    for (const f of ['src/prset/render.ts', 'src/prset/plain.ts', 'src/prset/requirements-section.ts', 'src/prset/github.ts', 'src/verify/report.ts', 'src/verify/evidence.ts', 'src/verify/requirements.ts']) {
      const text = readFileSync(join(FACTORY_ROOT, f), 'utf8');
      expect(text, f).not.toMatch(/agents\/browser|browse-|BROWSE_|keepBrowseFiles|out\/browse/);
    }
    // The saved pictures sit under the run's agents folder, a path the bundle never lists.
    expect(readFileSync(join(FACTORY_ROOT, 'src/agents/docker-runner.ts'), 'utf8')).toContain("'agents'");
  });
});

import { mkdirSync } from 'node:fs';
function mkdirSyncP(p: string): void {
  mkdirSync(p, { recursive: true });
}
