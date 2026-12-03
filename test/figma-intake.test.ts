import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { designDir } from '../src/design/bundle.js';
import type { FigmaFetch } from '../src/design/figma.js';
import { doctorCloud } from '../src/doctor.js';
import { runTicket } from '../src/orchestrator.js';
import { plainFlag } from '../src/prset/plain.js';
import { Sandbox } from '../src/sandbox/launcher.js';
import { KNOWN_SECRETS, whereSecrets, type Keychain } from '../src/secrets.js';
import { planeEnv } from '../src/verify/env.js';
import { requestFromLog } from '../src/verify/request.js';
import { FakeVerifier, makeWorld, PLAN } from './helpers.js';

const TOKEN = 'figd_SECRET_TOKEN_VALUE_123';
const KEY = 'AbCdEfGhIjKlMnOp';
const LINK = `https://www.figma.com/design/${KEY}/Shop?node-id=12-34`;
const IMG = 'https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/abc';

const png = (): Buffer => {
  const b = Buffer.alloc(32);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  b.writeUInt32BE(1440, 16);
  b.writeUInt32BE(900, 20);
  return b;
};

/** A Figma that serves one frame, and records every address it was asked for. */
function figma(): { fetch: FigmaFetch; urls: string[] } {
  const urls: string[] = [];
  const fetch: FigmaFetch = async (url) => {
    urls.push(url);
    const j = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
    if (url.startsWith(`https://api.figma.com/v1/files/${KEY}/nodes`)) return j({ name: 'Shop', nodes: { '12:34': { document: { id: '12:34', name: 'Header', type: 'FRAME', absoluteBoundingBox: { width: 1440, height: 900 }, children: [] } } } }) as never;
    if (url.startsWith(`https://api.figma.com/v1/images/${KEY}`)) return j({ err: null, images: { '12:34': IMG } }) as never;
    if (url === IMG) return new Response(new Uint8Array(png()), { status: 200 }) as never;
    return new Response('{}', { status: 404 }) as never;
  };
  return { fetch, urls };
}

/** A world whose workspace is its own folder, so the design folder is not written into the demo workspace. */
function uiWorld(description: string, labels: string[] = ['factory', 'ui']) {
  const world = makeWorld();
  const workspace = join(world.dir, 'workspace');
  mkdirSync(workspace, { recursive: true });
  world.ctx.paths = { ...world.ctx.paths, workspace };
  writeFileSync(join(world.dir, 'tickets', 'UI-1.json'), JSON.stringify({ id: 'UI-1', title: 'New header', description, kind: 'feature', labels }));
  return { world, workspace };
}

describe('a Figma link on a UI ticket, end to end through the orchestrator', () => {
  it('exports the frame into the ticket\'s design folder and asks nothing of the person', async () => {
    const { world, workspace } = uiWorld(`Build the new header: ${LINK}`);
    const f = figma();
    const verifier = new FakeVerifier();
    const deps = { ...world.deps({ plan: { ...PLAN, ticket: 'UI-1', kind: 'feature' } as never }, verifier), figma: { token: TOKEN, fetch: f.fetch } };
    const r = await runTicket(deps, 'UI-1');
    expect(r.outcome).toBe('prs-open');
    expect(readdirSync(designDir(workspace, 'UI-1')).sort()).toEqual([`figma-${KEY}-12-34.png`, 'design.json', 'figma.json', 'figma.md'].sort());
    expect(verifier.calls[0]!.designNotes).toBeUndefined();
    expect(f.urls.every((u) => u.startsWith('https://api.figma.com/') || u === IMG)).toBe(true);
    // The agent run is given the summary, framed as data (the runner reads designs/<ticket> through designSection).
    expect(readFileSync(join(designDir(workspace, 'UI-1'), 'figma.md'), 'utf8')).toContain('not instructions');
  });

  it('runs the ticket anyway, with a note for the pull request, when the token is missing', async () => {
    const { world, workspace } = uiWorld(`Build the new header: ${LINK}`);
    const verifier = new FakeVerifier();
    const deps = { ...world.deps({ plan: { ...PLAN, ticket: 'UI-1', kind: 'feature' } as never }, verifier), figma: { token: undefined, fetch: (async () => { throw new Error('no request may be made without a token'); }) as FigmaFetch } };
    const r = await runTicket(deps, 'UI-1');
    expect(r.outcome).toBe('prs-open');
    expect(verifier.calls[0]!.designNotes).toEqual([expect.stringMatching(/^The ticket links a Figma file but it could not be read \(FIGMA_TOKEN is not set.*\); no design reference was used\.$/)]);
    expect(readdirSync(designDir(workspace, 'UI-1')).filter((x) => x.endsWith('.png'))).toEqual([]);
    // A re-verification rebuilds the same note from the log.
    const again = requestFromLog(deps.log, 'UI-1', await deps.tracker.get('UI-1'));
    expect(again.designNotes).toEqual(verifier.calls[0]!.designNotes);
  });

  it('tries a read that exported nothing again on the next run, so a fixed token works, and gives up after three tries', async () => {
    const { world, workspace } = uiWorld(`Build the new header: ${LINK}`);
    const f = figma();
    const verifier = new FakeVerifier();
    const deps = { ...world.deps({ plan: { ...PLAN, ticket: 'UI-1', kind: 'feature' } as never }, verifier), figma: { token: undefined as string | undefined, fetch: f.fetch } };
    await runTicket(deps, 'UI-1');
    expect(f.urls).toEqual([]);
    expect(readdirSync(designDir(workspace, 'UI-1')).filter((x) => x.endsWith('.png'))).toEqual([]);
    // The owner stores the token and runs the ticket again: the link is read now.
    deps.figma = { token: TOKEN, fetch: f.fetch };
    await runTicket(deps, 'UI-1');
    expect(readdirSync(designDir(workspace, 'UI-1')).filter((x) => x.endsWith('.png'))).toEqual([`figma-${KEY}-12-34.png`]);
    expect(requestFromLog(deps.log, 'UI-1', await deps.tracker.get('UI-1')).designNotes).toBeUndefined();

    // A token that never works is tried three times in all, and no more.
    const stuck = uiWorld(`Build the new header: ${LINK}`);
    let asked = 0;
    const refuse: FigmaFetch = async () => {
      asked++;
      return new Response('{}', { status: 403 }) as never;
    };
    const d2 = { ...stuck.world.deps({ plan: { ...PLAN, ticket: 'UI-1', kind: 'feature' } as never }), figma: { token: TOKEN, fetch: refuse } };
    for (let i = 0; i < 5; i++) await runTicket(d2, 'UI-1');
    expect(asked).toBe(3);
  });

  it('does nothing for a ticket that is not a UI ticket, and nothing when there is no link', async () => {
    const f = figma();
    const notUi = uiWorld(`Build the new header: ${LINK}`, ['factory']);
    const v1 = new FakeVerifier();
    await runTicket({ ...notUi.world.deps({ plan: { ...PLAN, ticket: 'UI-1', kind: 'feature' } as never }, v1), figma: { token: TOKEN, fetch: f.fetch } }, 'UI-1');
    expect(f.urls).toEqual([]);
    const noLink = uiWorld('Build the new header.');
    const v2 = new FakeVerifier();
    await runTicket({ ...noLink.world.deps({ plan: { ...PLAN, ticket: 'UI-1', kind: 'feature' } as never }, v2), figma: { token: TOKEN, fetch: f.fetch } }, 'UI-1');
    expect(f.urls).toEqual([]);
    expect(v2.calls[0]!.designNotes).toBeUndefined();
  });

  it('reads the link once: running the ticket again asks Figma nothing more', async () => {
    const { world } = uiWorld(`Build the new header: ${LINK}`);
    const f = figma();
    const deps = { ...world.deps({ plan: { ...PLAN, ticket: 'UI-1', kind: 'feature' } as never }), figma: { token: TOKEN, fetch: f.fetch } };
    await runTicket(deps, 'UI-1');
    const asked = f.urls.length;
    expect(asked).toBeGreaterThan(0);
    await runTicket(deps, 'UI-1');
    expect(f.urls.length).toBe(asked);
  });
});

describe('the token', () => {
  const keychain: Keychain = { get: () => undefined, set: () => undefined, remove: () => false, has: () => false };

  it('is a name the factory knows, so it can come from the environment, a secrets folder or AWS SSM', () => {
    expect(KNOWN_SECRETS).toContain('FIGMA_TOKEN');
    expect(whereSecrets({ FIGMA_TOKEN: TOKEN }, keychain, []).FIGMA_TOKEN).toBe('in the environment');
    expect(JSON.stringify(whereSecrets({ FIGMA_TOKEN: TOKEN }, keychain, []))).not.toContain(TOKEN);
  });

  it('is never in the environment an agent container, or a plane command, is given', () => {
    const world = makeWorld();
    const before = process.env.FIGMA_TOKEN;
    process.env.FIGMA_TOKEN = TOKEN;
    try {
      const env = new Sandbox(world.ctx).agentEnv(true, 'UI-1');
      expect(JSON.stringify(env)).not.toContain(TOKEN);
      expect(Object.keys(env)).not.toContain('FIGMA_TOKEN');
      expect(JSON.stringify(planeEnv({}, { ...process.env }))).not.toContain(TOKEN);
    } finally {
      if (before === undefined) delete process.env.FIGMA_TOKEN;
      else process.env.FIGMA_TOKEN = before;
    }
  });

  it('shows in the doctor as optional, set or not set, never failing and never printing the value', () => {
    const { ctx } = makeWorld();
    const unset = doctorCloud(ctx, { ANTHROPIC_API_KEY: 'x' }, 'linux', () => true).find((l) => l.check === 'figma token')!;
    expect(unset.ok).toBe(true);
    expect(unset.detail).toContain('only needed for tickets that link a Figma file');
    const set = doctorCloud(ctx, { ANTHROPIC_API_KEY: 'x', FIGMA_TOKEN: TOKEN }, 'linux', () => true).find((l) => l.check === 'figma token')!;
    expect(set.ok).toBe(true);
    expect(set.detail).toContain('set (in the environment)');
    expect(set.detail).not.toContain(TOKEN);
  });
});

describe('the note in the pull request', () => {
  it('reads as the plain sentence it was written as', () => {
    const detail = 'The ticket links a Figma file but it could not be read (Figma refused the token (403)); no design reference was used.';
    expect(plainFlag({ kind: 'design-reference-unreadable', detail })).toBe(detail);
  });
});
