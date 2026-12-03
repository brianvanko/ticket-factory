import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadBundle, addImageData } from '../src/design/bundle.js';
import { makePng } from '../src/design/imagediff.js';
import { JiraTracker } from '../src/intake/jira.js';
import type { TicketAttachment } from '../src/intake/tracker.js';
import { runTicket } from '../src/orchestrator.js';
import type { Fetch } from '../src/util/http.js';
import { makeWorld, PLAN } from './helpers.js';

const png = makePng(20, 10, [1, 2, 3]);
const SITE = 'https://jira.test';

interface Seen {
  url: string;
  auth: string;
}
/** A fetch for a Jira site: the issue JSON, the attachment (redirected to a media host), and a record of who got the credentials. */
function site(opts: { attachment?: Record<string, unknown>[]; media?: Buffer; redirectTo?: string } = {}): { fetch: Fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seen.push({ url: u.href, auth: headers.authorization ?? '' });
    if (u.origin === SITE && u.pathname.startsWith('/rest/api/3/issue/')) return new Response(JSON.stringify({ key: 'UI-5', fields: { attachment: opts.attachment ?? [] } }), { status: 200 });
    if (u.origin === SITE && u.pathname.startsWith('/rest/api/3/attachment/content/')) return new Response(null, { status: 303, headers: { location: opts.redirectTo ?? 'https://media.example.test/file/abc?token=signed' } });
    if (u.origin === 'https://media.example.test') return new Response(new Uint8Array(opts.media ?? png), { status: 200, headers: { 'content-length': String((opts.media ?? png).length) } });
    return new Response('nope', { status: 404 });
  }) as Fetch;
  return { fetch, seen };
}
const jira = (fetch: Fetch) => new JiraTracker({ baseUrl: `${SITE}/`, email: 'bot@example.invalid', token: 't0ken', fetch, retryDelayMs: 1 });
const att = (id: string, over: Record<string, unknown> = {}) => ({ id, filename: `card-${id}.png`, mimeType: 'image/png', size: png.length, content: `${SITE}/rest/api/3/attachment/content/${id}`, ...over });

describe('Jira attachments', () => {
  it('lists attachments served from the Jira site and ignores any other host', async () => {
    const { fetch } = site({ attachment: [att('1'), att('2', { content: 'https://evil.example.test/x.png' }), { id: '3' }] });
    const list = await jira(fetch).attachments('UI-5');
    expect(list.map((a) => a.id)).toEqual(['1']);
    expect(list[0]).toMatchObject({ filename: 'card-1.png', mimeType: 'image/png' });
  });

  it('downloads through the redirect and sends credentials only to the Jira host', async () => {
    const { fetch, seen } = site({ attachment: [att('1')] });
    const t = jira(fetch);
    const [a] = await t.attachments('UI-5');
    const data = await t.download!(a!, 1_000_000);
    expect(data.equals(png)).toBe(true);
    const content = seen.filter((s) => s.url.includes('/attachment/content/'));
    expect(content[0]!.auth).toMatch(/^Basic /);
    const media = seen.find((s) => s.url.startsWith('https://media.example.test'))!;
    expect(media.auth).toBe('');
  });

  it('refuses to send credentials to another host, a plain-http redirect and an oversized file', async () => {
    const t = jira(site().fetch);
    const other: TicketAttachment = { id: '9', filename: 'x.png', mimeType: 'image/png', size: 1, url: 'https://evil.example.test/x.png' };
    await expect(t.download!(other, 1000)).rejects.toThrow(/refusing to send credentials/);
    const mine: TicketAttachment = { id: '1', filename: 'x.png', mimeType: 'image/png', size: 1, url: `${SITE}/rest/api/3/attachment/content/1` };
    await expect(jira(site({ redirectTo: 'http://media.example.test/x' }).fetch).download!(mine, 1000)).rejects.toThrow(/redirect to http/);
    await expect(jira(site().fetch).download!(mine, 5)).rejects.toThrow(/more than 5/);
  });
});

describe('addImageData', () => {
  it('keeps real images only, names them from the bytes, and does not add one twice', () => {
    const w = makeWorld();
    const dir = w.dir;
    const first = addImageData(dir, 'UI-5', [
      { name: 'Card Final!.png', data: png },
      { name: 'trick.png', data: Buffer.from('<script>alert(1)</script>') },
      { name: '../../escape.png', data: png },
    ]);
    expect(first.added).toEqual(['jira-Card-Final-.png', 'jira-escape.png']);
    expect(first.skipped[0]).toMatch(/trick\.png: not a PNG, JPEG or WebP/);
    expect(addImageData(dir, 'UI-5', [{ name: 'Card Final!.png', data: png }]).added).toEqual([]);
    expect(readdirSync(join(dir, 'designs', 'UI-5')).sort()).toEqual(['jira-Card-Final-.png', 'jira-escape.png']);
    expect(existsSync(join(dir, '..', 'escape.png'))).toBe(false);
  });

  it('stops at ten images', () => {
    const w = makeWorld();
    const many = Array.from({ length: 12 }, (_, i) => ({ name: `i${i}.png`, data: png }));
    const r = addImageData(w.dir, 'UI-5', many);
    expect(r.added).toHaveLength(10);
    expect(r.skipped).toHaveLength(2);
    expect(loadBundle(w.dir, { id: 'UI-5', description: '' })!.images).toHaveLength(10);
  });
});

describe('the orchestrator and a UI ticket with attachments', () => {
  it('fetches the attachments into the ticket\'s design folder once, before planning', async () => {
    const world = makeWorld();
    // Never the engine's demo workspace: the fetched images are written into it.
    world.ctx.paths = { ...world.ctx.paths, workspace: join(world.dir, 'workspace') };
    writeFileSync(join(world.dir, 'tickets', 'UI-5.json'), JSON.stringify({ id: 'UI-5', title: 'Card', description: 'A card.', kind: 'feature', labels: ['ui'] }));
    const deps = world.deps({ plan: { ...PLAN, ticket: 'UI-5' } });
    let downloads = 0;
    const tracker = deps.tracker as unknown as Record<string, unknown>;
    tracker.attachments = async () => [{ id: '1', filename: 'card.png', mimeType: 'image/png', size: png.length, url: 'x' }, { id: '2', filename: 'notes.pdf', mimeType: 'application/pdf', size: 10, url: 'y' }];
    tracker.download = async () => { downloads++; return png; };
    await runTicket(deps, 'UI-5').catch(() => undefined);
    expect(downloads).toBe(1);
    expect(readdirSync(join(world.ctx.paths.workspace, 'designs', 'UI-5'))).toEqual(['jira-card.png']);
    await runTicket(deps, 'UI-5').catch(() => undefined);
    expect(downloads).toBe(1);
  });
});
