import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { KNOWN_SECRETS, MacKeychain, loadSecrets, secret, type Keychain } from '../src/secrets.js';
import { Alerter, judgeHealth } from '../src/service/alert.js';
import { Service } from '../src/service/service.js';
import { sign, signatureOk, startWebhook } from '../src/service/webhook.js';
import type { Fetch } from '../src/util/http.js';
import { makeWorld } from './helpers.js';

const memoryKeychain = (items: Record<string, string> = {}): Keychain => ({
  get: (n) => items[n],
  has: (n) => n in items,
  set: (n, v) => void (items[n] = v),
  remove: (n) => delete items[n],
});

describe('secrets', () => {
  it('takes the environment first, then the keychain, and fills only what is missing', () => {
    const kc = memoryKeychain({ GITHUB_TOKEN: 'from-keychain', JIRA_API_TOKEN: 'jira-keychain' });
    expect(secret('GITHUB_TOKEN', { GITHUB_TOKEN: 'from-env' }, kc)).toBe('from-env');
    expect(secret('GITHUB_TOKEN', {}, kc)).toBe('from-keychain');
    const env: NodeJS.ProcessEnv = { GITHUB_TOKEN: 'from-env' };
    expect(loadSecrets(env, kc)).toEqual(['JIRA_API_TOKEN']);
    expect(env).toMatchObject({ GITHUB_TOKEN: 'from-env', JIRA_API_TOKEN: 'jira-keychain' });
  });

  it('never touches a keychain item the factory does not own, and does nothing off macOS', () => {
    const mac = new MacKeychain('darwin');
    expect(mac.get('SOME_OTHER_ITEM')).toBeUndefined();
    expect(mac.has('login')).toBe(false);
    expect(() => mac.set('SOME_OTHER_ITEM', 'x')).toThrow(/not a name the factory uses/);
    expect(() => mac.set('GITHUB_TOKEN', 'two\nlines')).toThrow(/one non-empty line/);
    const linux = new MacKeychain('linux');
    expect(linux.get('GITHUB_TOKEN')).toBeUndefined();
    expect(() => linux.set('GITHUB_TOKEN', 'x')).toThrow(/only available on macOS/);
    expect(KNOWN_SECRETS).toContain('ANTHROPIC_API_KEY');
  });
});

describe('alerts', () => {
  const dir = () => mkdtempSync(join(tmpdir(), 'alerts-'));
  const msg = { key: 'job-failed:ticket:BUG-1', title: 'Job failed', body: 'it broke' };

  it('sends once per key, then stays quiet until the repeat time has passed', async () => {
    let t = 1_000_000;
    const ran: string[][] = [];
    const a = new Alerter(dir(), { channels: [{ type: 'command', command: '/usr/bin/notify', args: ['-x'] }], repeatHours: 2, budgetWarnAt: 0.8, stallSeconds: 300 }, { now: () => t, run: async (c, args, env) => void ran.push([c, ...args, env.FACTORY_ALERT_TITLE!, env.FACTORY_ALERT_BODY!]) });
    expect((await a.send(msg)).sent).toEqual(['command']);
    expect(ran).toEqual([['/usr/bin/notify', '-x', 'Job failed', 'it broke']]);
    expect((await a.send(msg)).skipped).toBe('sent recently');
    expect((await a.send({ ...msg, key: 'other' })).sent).toEqual(['command']);
    t += 3 * 3_600_000;
    expect((await a.send(msg)).sent).toEqual(['command']);
  });

  it('keeps going when one channel fails, and logs the failure', async () => {
    const d = dir();
    const a = new Alerter(d, { channels: [{ type: 'command', command: 'bad', args: [] }, { type: 'webhook', secret: 'FACTORY_ALERT_WEBHOOK' }], repeatHours: 1, budgetWarnAt: 0.8, stallSeconds: 300 }, {
      run: async () => { throw new Error('no such program'); },
      secret: () => 'https://hooks.example.test/x',
      fetch: (async () => new Response('ok', { status: 200 })) as Fetch,
    });
    expect((await a.send(msg)).sent).toEqual(['webhook']);
    expect(readFileSync(join(d, 'alerts.log'), 'utf8')).toMatch(/command failed .*no such program/);
  });

  it('puts message text in the environment, never in the AppleScript, so it cannot change what the script does', async () => {
    const calls: { command: string; args: string[]; env: Record<string, string> }[] = [];
    const a = new Alerter(dir(), { channels: [{ type: 'macos' }], repeatHours: 1, budgetWarnAt: 0.8, stallSeconds: 300 }, { platform: 'darwin', run: async (command, args, env) => void calls.push({ command, args, env }) });
    await a.send({ key: 'k', title: 'x" & do shell script "rm -rf ~', body: 'y' });
    expect(calls[0]!.command).toBe('osascript');
    expect(calls[0]!.args.join(' ')).not.toContain('rm -rf');
    expect(calls[0]!.env.FACTORY_ALERT_TITLE).toContain('do shell script');
  });

  it('only posts to an https webhook, and says so when the URL is missing', async () => {
    const d = dir();
    const post = (url: string | undefined) => new Alerter(d, { channels: [{ type: 'webhook', secret: 'FACTORY_ALERT_WEBHOOK' }], repeatHours: 1, budgetWarnAt: 0.8, stallSeconds: 300 }, { secret: () => url, fetch: (async () => new Response('ok')) as Fetch }).send({ key: url ?? 'none', title: 't', body: 'b' });
    expect((await post('http://insecure.example.test')).sent).toEqual([]);
    expect((await post(undefined)).sent).toEqual([]);
    expect(readFileSync(join(d, 'alerts.log'), 'utf8')).toMatch(/must start with https/);
    expect(readFileSync(join(d, 'alerts.log'), 'utf8')).toMatch(/no FACTORY_ALERT_WEBHOOK/);
  });

  it('does nothing when no channel is configured', async () => {
    expect((await new Alerter(dir(), { channels: [], repeatHours: 1, budgetWarnAt: 0.8, stallSeconds: 300 }).send(msg)).skipped).toMatch(/no alert channels/);
  });
});

describe('health', () => {
  const alive = (pid: number) => pid === 1;
  it('is healthy when the status is fresh and the process exists, and says why when not', () => {
    const now = Date.parse('2026-01-01T00:10:00Z');
    expect(judgeHealth({ at: '2026-01-01T00:09:30Z', pid: 1, state: 'idle' }, now, 300, alive)).toEqual({ ok: true });
    expect(judgeHealth(null, now, 300, alive).problem).toMatch(/never written a status/);
    expect(judgeHealth({ at: '2026-01-01T00:09:30Z', pid: 2, state: 'idle' }, now, 300, alive).problem).toMatch(/process 2 is not running/);
    expect(judgeHealth({ at: '2026-01-01T00:00:00Z', pid: 1, state: 'running' }, now, 300, alive).problem).toMatch(/not written its status for 600s/);
  });
});

describe('webhook receiver', () => {
  const SECRET = 'a-long-shared-secret-for-tests';
  let closers: (() => void)[] = [];
  afterEach(() => { closers.forEach((c) => c()); closers = []; });

  async function start(over: { maxPerMinute?: number } = {}) {
    const inboxDir = join(mkdtempSync(join(tmpdir(), 'hook-')), 'inbox');
    let polled = 0;
    const server = await startWebhook({ port: 0, bind: '127.0.0.1', secret: SECRET, inboxDir, onJira: () => void polled++, ...over });
    closers.push(() => server.close());
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (path: string, body: string, sig: string | null = sign(SECRET, body)) => fetch(base + path, { method: 'POST', body, headers: sig ? { 'x-factory-signature': sig } : {} });
    return { inboxDir, post, polled: () => polled, base };
  }

  it('turns a signed alert into an inbox file, and a signed Jira event into a backlog poll', async () => {
    const h = await start();
    const alert = JSON.stringify({ title: 'Checkout 500s', body: 'spike since 10:02', source: 'sentry', repo: 'api' });
    expect((await h.post('/alert', alert)).status).toBe(202);
    const files = readdirSync(h.inboxDir);
    expect(files).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(h.inboxDir, files[0]!), 'utf8'))).toMatchObject({ title: 'Checkout 500s', source: 'sentry' });
    expect((await h.post('/jira', '{"issue":{"key":"X-1"}}')).status).toBe(202);
    expect(h.polled()).toBe(1);
  });

  it('refuses a missing, wrong or forged signature, a malformed alert, other paths and methods, and big bodies', async () => {
    const h = await start();
    const alert = JSON.stringify({ title: 't' });
    expect((await h.post('/alert', alert, null)).status).toBe(401);
    expect((await h.post('/alert', alert, sign('wrong-secret-wrong-secret', alert))).status).toBe(401);
    expect((await h.post('/alert', `${alert} `, sign(SECRET, alert))).status).toBe(401);
    expect((await h.post('/jira', '{}', 'sha256=zz')).status).toBe(401);
    expect((await h.post('/alert', '{"nope":1}')).status).toBe(400);
    expect((await h.post('/other', '{}')).status).toBe(404);
    expect((await fetch(h.base + '/alert')).status).toBe(405);
    const big = 'x'.repeat(70_000);
    const res = await h.post('/alert', big).catch(() => ({ status: 413 }));
    expect(res.status).toBe(413);
    expect(existsSync(h.inboxDir) ? readdirSync(h.inboxDir) : []).toEqual([]);
    expect(h.polled()).toBe(0);
  });

  it('limits how many requests it takes in a minute, and will not start with a weak secret', async () => {
    const h = await start({ maxPerMinute: 2 });
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await h.post('/jira', '{}')).status);
    expect(codes).toEqual([202, 202, 429]);
    await expect(startWebhook({ port: 0, bind: '127.0.0.1', secret: 'short', inboxDir: '/tmp/x', onJira: () => undefined })).rejects.toThrow(/at least 16/);
    expect(signatureOk(SECRET, Buffer.from('a'), sign(SECRET, 'a'))).toBe(true);
    expect(signatureOk(SECRET, Buffer.from('a'), undefined)).toBe(false);
  });
});

describe('the service: alerts, learning, backlog', () => {
  function setup(config: Record<string, unknown> = {}, hooks: Record<string, unknown> = {}) {
    const world = makeWorld();
    world.ctx.paths = { ...world.ctx.paths, workspace: join(world.dir, 'workspace') };
    Object.assign(world.ctx.config.service, { maxAttempts: 1, ...config });
    const sent: string[] = [];
    let t = Date.parse('2026-01-01T00:00:00Z');
    const svc = new Service(world.ctx, {
      wire: () => world.deps({}),
      runTicket: async () => { throw new Error('boom'); },
      maintain: async () => { throw new Error('no maintain here'); },
      alertDeps: { run: async (_c: string, _a: string[], env: Record<string, string>) => void sent.push(`${env.FACTORY_ALERT_TITLE}: ${env.FACTORY_ALERT_BODY}`) },
      now: () => t,
      say: () => undefined,
      ...hooks,
    } as never, join(world.dir, 'tickets'));
    return { world, svc, sent, advance: (ms: number) => (t += ms) };
  }
  const alerts = { alerts: { channels: [{ type: 'command', command: 'notify', args: [] }], repeatHours: 6, budgetWarnAt: 0.8, stallSeconds: 300 } };

  it('alerts when a job fails for good, once, and not when it will be retried', async () => {
    const { svc, sent } = setup(alerts);
    svc.queue.enqueue({ kind: 'ticket', target: 'BUG-1', source: 'human' });
    await svc.tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/ticket BUG-1 failed: It failed 1 times and is left for you\. Last error: boom/);
    const retrying = setup({ ...alerts, maxAttempts: 3 });
    retrying.svc.queue.enqueue({ kind: 'ticket', target: 'BUG-2', source: 'human' });
    await retrying.svc.tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(retrying.sent).toEqual([]);
  });

  it('runs a scheduled learn once per workspace, not once per repo, and tells you when it found something', async () => {
    let calls = 0;
    const { svc, sent, advance } = setup({ ...alerts, schedule: [{ job: 'learn', everyHours: 24 }] }, { learn: async () => { calls++; return { checked: 2, proposed: 3, problems: [], file: '/ws/memory/proposed/api.md' }; } });
    await svc.tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(1);
    expect(svc.queue.list().filter((j) => j.kind === 'learn')).toHaveLength(1);
    expect(sent.join()).toContain('new lessons proposed');
    await svc.tick();
    expect(calls).toBe(1);
    advance(25 * 3_600_000);
    await svc.tick();
    expect(calls).toBe(2);
  });

  it('polls the backlog right away when the webhook asks, even inside the interval', async () => {
    const { world, svc } = setup({ triggers: [{ type: 'backlog', label: 'factory-ready', everyMinutes: 60 }] }, { runTicket: async (_d: unknown, id: string) => ({ ticket: id, outcome: 'prs-open', prs: [], rounds: 1 }) });
    await svc.tick();
    expect(svc.queue.list()).toHaveLength(0);
    (await import('node:fs')).writeFileSync(join(world.dir, 'tickets', 'LBL-1.json'), JSON.stringify({ id: 'LBL-1', title: 't', description: 'd', kind: 'bug', labels: ['factory-ready'] }));
    await svc.tick();
    expect(svc.queue.list()).toHaveLength(0);
    svc.pollBacklogNow = true;
    await svc.tick();
    expect(svc.queue.list().map((j) => j.target)).toEqual(['LBL-1']);
  });

  it('keeps a separate poll time for each backlog label, so two triggers do not starve each other', async () => {
    const { world, svc } = setup({ triggers: [{ type: 'backlog', label: 'alpha', everyMinutes: 10 }, { type: 'backlog', label: 'beta', everyMinutes: 10 }] }, { runTicket: async (_d: unknown, id: string) => ({ ticket: id, outcome: 'prs-open', prs: [], rounds: 1 }) });
    const fs = await import('node:fs');
    fs.writeFileSync(join(world.dir, 'tickets', 'A-1.json'), JSON.stringify({ id: 'A-1', title: 't', description: 'd', kind: 'bug', labels: ['alpha'] }));
    fs.writeFileSync(join(world.dir, 'tickets', 'B-1.json'), JSON.stringify({ id: 'B-1', title: 't', description: 'd', kind: 'bug', labels: ['beta'] }));
    await svc.tick();
    expect(svc.queue.list().map((j) => j.target).sort()).toEqual(['A-1', 'B-1']);
  });
});
