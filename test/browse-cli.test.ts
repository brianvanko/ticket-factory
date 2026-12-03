import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FACTORY_ROOT } from '../src/config.js';

interface CliModule {
  MAX_OUTPUT_CHARS: number;
  MAX_SHOT_BYTES: number;
  capOutput(text: string, max?: number): string;
  shotName(name: unknown): string;
  plan(argv: string[]): { method: string; route: string; body?: unknown; shot?: string };
  run(argv: string[], env: Record<string, string>, fetchFn?: typeof fetch): Promise<string>;
}
interface ServerModule {
  createApp(driver: unknown, opts: { token: string; origin: string }): Server;
}
let cli: CliModule;
let srv: ServerModule;
beforeAll(async () => {
  cli = (await import(pathToFileURL(join(FACTORY_ROOT, 'docker/browse/browse.mjs')).href)) as CliModule;
  srv = (await import(pathToFileURL(join(FACTORY_ROOT, 'docker/browse/server.mjs')).href)) as ServerModule;
});

describe('the browse command line', () => {
  it('turns each command into one request', () => {
    expect(cli.plan(['open', '/orders'])).toMatchObject({ route: '/open', body: { path: '/orders' } });
    expect(cli.plan(['snapshot'])).toMatchObject({ route: '/snapshot' });
    expect(cli.plan(['click', '7'])).toMatchObject({ route: '/click', body: { ref: 7 } });
    expect(cli.plan(['fill', '3', 'two', 'words'])).toMatchObject({ route: '/fill', body: { ref: 3, text: 'two words' } });
    expect(cli.plan(['screenshot', 'cart-page'])).toMatchObject({ route: '/screenshot', shot: 'cart-page' });
    expect(cli.plan(['console'])).toMatchObject({ method: 'GET', route: '/console' });
    expect(cli.plan(['close'])).toMatchObject({ route: '/close' });
  });

  it('has no command that runs script, downloads, uploads or opens another tab', () => {
    for (const cmd of ['eval', 'evaluate', 'download', 'upload', 'newtab', 'goto', 'cookie', 'storage']) expect(() => cli.plan([cmd, 'x'])).toThrow(/usage/);
    expect(() => cli.plan([])).toThrow(/usage/);
  });

  it('wants the right number of arguments, in plain words', () => {
    expect(() => cli.plan(['open'])).toThrow(/one path/);
    expect(() => cli.plan(['open', '/a', '/b'])).toThrow(/one path/);
    expect(() => cli.plan(['click'])).toThrow(/ref/);
    expect(() => cli.plan(['fill', '3'])).toThrow(/text/);
  });

  it('accepts only plain screenshot names, so a name cannot walk out of the folder', () => {
    expect(cli.shotName('Cart-1')).toBe('cart-1');
    for (const bad of ['', '../x', 'a/b', 'a b', '.hidden', 'x'.repeat(41), undefined, null]) expect(() => cli.shotName(bad), String(bad)).toThrow();
  });

  it('caps what it prints', () => {
    const out = cli.capOutput('z'.repeat(cli.MAX_OUTPUT_CHARS * 2));
    expect(out.length).toBeLessThan(cli.MAX_OUTPUT_CHARS + 100);
    expect(out).toContain('[cut at');
    expect(cli.capOutput('ok')).toBe('ok');
  });
});

describe('the command line against the real server layer, with a fake browser behind it', () => {
  const TOKEN = 'k'.repeat(40);
  let server: Server | undefined;
  const log: string[] = [];
  const driver = {
    open: async (url: string) => (log.push(`open ${url}`), { path: '/orders', title: 'Orders' }),
    snapshot: async () => '/orders  title: Orders\n[1] link "Home" -> /',
    click: async (n: number) => (log.push(`click ${n}`), { path: '/', title: 'Home' }),
    fill: async () => ({ path: '/', title: '' }),
    screenshot: async () => Buffer.from('/9j/fake-jpeg-bytes'),
    console: () => ['HTTP: 404 GET /missing'],
    close: async () => ({}),
  };
  const env = async (extra: Record<string, string> = {}): Promise<Record<string, string>> => {
    server = srv.createApp(driver, { token: TOKEN, origin: 'http://shop.localhost:4020' });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const out = mkdtempSync(join(tmpdir(), 'browse-out-'));
    return { BROWSE_URL: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, BROWSE_TOKEN: TOKEN, BROWSE_OUT: out, ...extra };
  };
  afterEach(async () => {
    log.length = 0;
    if (server) await new Promise((r) => server!.close(r));
    server = undefined;
  });

  it('opens a page, reads it, clicks, and lists the console', async () => {
    const e = await env();
    expect(await cli.run(['open', '/orders'], e)).toBe('now at /orders  title: Orders');
    expect(await cli.run(['snapshot'], e)).toContain('[1] link "Home"');
    expect(await cli.run(['click', '1'], e)).toBe('now at /  title: Home');
    expect(await cli.run(['console'], e)).toBe('HTTP: 404 GET /missing');
    expect(log).toEqual(['open http://shop.localhost:4020/orders', 'click 1']);
  });

  it('refuses an address off the stack with the server\'s own reason, and the browser is never asked', async () => {
    const e = await env();
    await expect(cli.run(['open', 'http://evil.example/'], e)).rejects.toThrow(/path|stack/);
    await expect(cli.run(['open', '//evil.example'], e)).rejects.toThrow(/stack|path/);
    expect(log).toEqual([]);
  });

  it('is refused by a sidecar that does not know its token', async () => {
    const e = await env({ BROWSE_TOKEN: 'x'.repeat(40) });
    await expect(cli.run(['snapshot'], e)).rejects.toThrow(/token/);
  });

  it('saves a screenshot as a small jpeg under the output folder and nowhere else', async () => {
    const e = await env();
    const said = await cli.run(['screenshot', 'orders-page'], e);
    const file = join(e.BROWSE_OUT!, 'orders-page.jpg');
    expect(said).toContain(file);
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).size).toBeLessThanOrEqual(cli.MAX_SHOT_BYTES);
    expect(readFileSync(file).toString()).toContain('fake-jpeg-bytes');
  });

  it('says plainly when there is no browser in this run', async () => {
    await expect(cli.run(['snapshot'], {})).rejects.toThrow(/not available in this run/);
  });
});
