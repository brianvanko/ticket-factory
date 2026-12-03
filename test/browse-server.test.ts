import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FACTORY_ROOT } from '../src/config.js';

/** The sidecar is a plain .mjs file that runs in the journey image, so the tests load it by path and use its exported rules. */
interface Driver {
  open(url: string): Promise<unknown>;
  snapshot(): Promise<string>;
  click(n: number): Promise<unknown>;
  fill(n: number, text: string): Promise<unknown>;
  screenshot(): Promise<Buffer>;
  console(): string[];
  close(): Promise<unknown>;
}
interface ServerModule {
  MAX_SNAPSHOT_CHARS: number;
  MAX_CONSOLE_ENTRIES: number;
  MAX_FILL_CHARS: number;
  MAX_SHOT_BYTES: number;
  browserHost(base: string): { base: string; rule: string | null };
  allowedOrigins(env: Record<string, string>): Set<string>;
  primaryOrigin(env: Record<string, string>): string;
  resolveOpenPath(path: unknown, origin: string): string;
  isAllowedRequestUrl(url: string, origins: Set<string>): boolean;
  redact(text: string): string;
  capText(text: string, max?: number): string;
  authorized(header: unknown, token: unknown): boolean;
  ConsoleLog: new (origins: Set<string>) => { add(kind: string, text: string): void; blocked(url: string): void; recent(): string[] };
  createApp(driver: Driver, opts: { token: string; origin: string }): Server;
}
let m: ServerModule;
beforeAll(async () => {
  m = (await import(pathToFileURL(join(FACTORY_ROOT, 'docker/browse/server.mjs')).href)) as ServerModule;
});

const ENV = { TARGET_shop_web: 'http://shop:4020', TARGET_shop_api: 'http://shop:4010', TARGET_pricing: 'http://pricing:4101', BROWSE_TARGET: 'shop-web' };
const ORIGIN = 'http://shop.localhost:4020';
// Built from pieces so this file holds no address-shaped literal.
const ADDR = ['someone', 'example.invalid'].join('@');
const ADDR2 = ['other.name+tag', 'sub.example.org'].join('@');

describe('which addresses the browser may reach', () => {
  it('maps plain-http services to <service>.localhost the way the journey runner does, and keeps both spellings allowed', () => {
    expect(m.browserHost('http://shop:4020')).toEqual({ base: 'http://shop.localhost:4020', rule: 'MAP shop.localhost shop' });
    expect(m.primaryOrigin(ENV)).toBe(ORIGIN);
    const o = m.allowedOrigins(ENV);
    for (const url of ['http://shop:4020/x', 'http://shop.localhost:4020/x', 'http://shop.localhost:4010/api', 'http://pricing.localhost:4101/']) expect(m.isAllowedRequestUrl(url, o), url).toBe(true);
  });

  it('refuses every other host, port and scheme', () => {
    const o = m.allowedOrigins(ENV);
    for (const url of [
      'http://example.com/',
      'https://shop.localhost:4020/',
      'http://shop.localhost:9999/',
      'http://shop.localhost.evil.example:4020/',
      'http://169.254.169.254/latest/meta-data/',
      'http://127.0.0.1:9222/',
      'http://host.docker.internal/',
      'ftp://shop:4020/',
      'file:///etc/passwd',
      'data:text/html,<script>alert(1)</script>',
      'javascript:alert(1)',
      'ws://shop.localhost:4020/',
      'not a url',
      '',
    ]) {
      expect(m.isAllowedRequestUrl(url, o), url).toBe(false);
    }
  });

  it('says which target the browser opens, and refuses a name the stack does not have', () => {
    expect(() => m.primaryOrigin({ ...ENV, BROWSE_TARGET: 'nope' })).toThrow(/not a stack target/);
  });
});

describe('what `open` accepts', () => {
  it('takes a path on the stack, with a query', () => {
    expect(m.resolveOpenPath('/orders', ORIGIN)).toBe('http://shop.localhost:4020/orders');
    expect(m.resolveOpenPath('/products/MUG-001?x=1', ORIGIN)).toBe('http://shop.localhost:4020/products/MUG-001?x=1');
  });

  it('refuses another host however it is written', () => {
    for (const p of ['http://evil.example/', 'https://evil.example', '//evil.example/x', '/\\evil.example', 'orders', '', '/a\nb', '/a\u0000b', '/' + 'x'.repeat(600), 42, null, undefined]) {
      expect(() => m.resolveOpenPath(p, ORIGIN), String(p).slice(0, 30)).toThrow();
    }
  });

  it('keeps an @ trick on the stack origin', () => {
    // A path that begins with a single slash cannot change the host, whatever follows.
    expect(new URL(m.resolveOpenPath('/@evil.example/x', ORIGIN)).host).toBe('shop.localhost:4020');
  });
});

describe('what comes back to the agent', () => {
  it('removes email addresses and caps long text with a note', () => {
    expect(m.redact(`write to ${ADDR} or ${ADDR2} now`)).not.toMatch(/@/);
    const long = m.capText('x'.repeat(m.MAX_SNAPSHOT_CHARS + 5000));
    expect(long.length).toBeLessThan(m.MAX_SNAPSHOT_CHARS + 300);
    expect(long).toContain('[cut:');
    expect(m.capText('short')).toBe('short');
  });

  it('keeps the last 50 console entries, one short line each, and names only the host of a refused request', () => {
    const log = new m.ConsoleLog(new Set());
    for (let i = 0; i < 400; i++) log.add('console error', `boom ${i} ${'y'.repeat(600)}`);
    log.blocked('http://169.254.169.254/latest/meta-data/?token=abc');
    const recent = log.recent();
    expect(recent).toHaveLength(m.MAX_CONSOLE_ENTRIES);
    expect(recent.every((l) => l.length <= 330)).toBe(true);
    const last = recent[recent.length - 1]!;
    expect(last).toContain('169.254.169.254');
    expect(last).not.toContain('token=abc');
  });

  it('checks the token without leaking its length to a short guess', () => {
    const t = 'a'.repeat(48);
    expect(m.authorized(t, t)).toBe(true);
    expect(m.authorized('b'.repeat(48), t)).toBe(false);
    expect(m.authorized('a'.repeat(47), t)).toBe(false);
    expect(m.authorized(undefined, t)).toBe(false);
    expect(m.authorized('short', 'short')).toBe(false); // a token under 16 characters is never accepted
  });
});

describe('the HTTP API', () => {
  const TOKEN = 't'.repeat(40);
  let server: Server | undefined;
  const calls: string[] = [];
  const driver = (over: Partial<Driver> = {}): Driver => ({
    open: async (url) => (calls.push(`open ${url}`), { path: '/orders', title: 'Orders' }),
    snapshot: async () => `page text for ${ADDR}`,
    click: async (n) => (calls.push(`click ${n}`), { path: '/', title: '' }),
    fill: async (n, t) => (calls.push(`fill ${n} ${t}`), { path: '/', title: '' }),
    screenshot: async () => Buffer.from('jpeg-bytes'),
    console: () => ['HTTP: 404 GET /x'],
    close: async () => ({}),
    ...over,
  });
  const start = async (d: Driver): Promise<string> => {
    server = m.createApp(d, { token: TOKEN, origin: ORIGIN });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  };
  afterEach(async () => {
    calls.length = 0;
    if (server) await new Promise((r) => server!.close(r));
    server = undefined;
  });
  const post = (base: string, route: string, body: unknown, token: string | null = TOKEN) =>
    fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { 'x-browse-token': token } : {}) }, body: JSON.stringify(body) });

  it('answers a health probe without a token and everything else only with the right one', async () => {
    const base = await start(driver());
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect((await post(base, '/open', { path: '/' }, null)).status).toBe(401);
    expect((await post(base, '/open', { path: '/' }, 'wrong'.padEnd(40, 'x'))).status).toBe(401);
    expect((await fetch(`${base}/console`)).status).toBe(401);
    expect(calls).toEqual([]);
    expect((await post(base, '/open', { path: '/orders' })).status).toBe(200);
    expect(calls).toEqual(['open http://shop.localhost:4020/orders']);
  });

  it('never calls the browser for an address off the stack', async () => {
    const base = await start(driver());
    for (const p of ['http://evil.example/', '//evil.example', '/\\x']) {
      const r = await post(base, '/open', { path: p });
      expect(r.status).toBe(400);
      expect(((await r.json()) as { error: string }).error).toMatch(/path|stack|allowed/);
    }
    expect(calls).toEqual([]);
  });

  it('refuses unknown routes, bad JSON, bad refs, long text and oversized bodies, each with a plain reason', async () => {
    const base = await start(driver());
    expect((await post(base, '/evaluate', { script: 'alert(1)' })).status).toBe(404);
    expect((await post(base, '/download', {})).status).toBe(404);
    const bad = await fetch(`${base}/open`, { method: 'POST', headers: { 'x-browse-token': TOKEN }, body: '{nope' });
    expect(bad.status).toBe(400);
    for (const ref of [0, -1, 1.5, 'x', 99999, null]) expect((await post(base, '/click', { ref })).status, String(ref)).toBe(400);
    expect((await post(base, '/fill', { ref: 3, text: 'x'.repeat(m.MAX_FILL_CHARS + 1) })).status).toBe(400);
    expect((await post(base, '/fill', { ref: 3 })).status).toBe(400);
    expect((await post(base, '/open', { path: '/' + 'a'.repeat(40_000) })).status).toBe(400);
    expect(calls).toEqual([]);
    expect((await post(base, '/fill', { ref: 3, text: 'hello' })).status).toBe(200);
    expect(calls).toEqual(['fill 3 hello']);
  });

  it('removes email addresses from a snapshot and caps its size', async () => {
    const base = await start(driver({ snapshot: async () => `intro ${ADDR}\n${'line\n'.repeat(10_000)}` }));
    const body = (await (await post(base, '/snapshot', {})).json()) as { text: string };
    expect(body.text).not.toMatch(/@/);
    expect(body.text.length).toBeLessThan(m.MAX_SNAPSHOT_CHARS + 300);
    expect(body.text).toContain('[cut:');
  });

  it('refuses a screenshot over the cap instead of returning it', async () => {
    const base = await start(driver({ screenshot: async () => Buffer.alloc(m.MAX_SHOT_BYTES + 1) }));
    expect((await post(base, '/screenshot', {})).status).toBe(400);
    const ok = await start(driver());
    expect(ok).toBeTruthy();
  });

  it('does one thing at a time, in the order asked', async () => {
    const order: string[] = [];
    const slow = driver({
      click: async (n) => {
        order.push(`start ${n}`);
        await new Promise((r) => setTimeout(r, 60));
        order.push(`end ${n}`);
        return { path: '/', title: '' };
      },
    });
    const base = await start(slow);
    await Promise.all([post(base, '/click', { ref: 1 }), post(base, '/click', { ref: 2 })]);
    expect(order).toEqual(['start 1', 'end 1', 'start 2', 'end 2']);
  });

  it('does not show a stack trace for a failure inside the browser', async () => {
    const base = await start(driver({ snapshot: async () => { throw new Error('page crashed\n    at secret/path.js:1:1'); } }));
    const r = await post(base, '/snapshot', {});
    expect(r.status).toBe(500);
    const text = JSON.stringify(await r.json());
    expect(text).toContain('page crashed');
    expect(text).not.toContain('secret/path.js');
  });
});
