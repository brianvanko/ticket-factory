import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sign, startWebhook } from '../src/service/webhook.js';

const SECRET = 'a-secret-that-is-long-enough';
const closers: (() => void)[] = [];
afterEach(() => {
  while (closers.length) closers.pop()!();
});

async function start(over: { maxPerMinute?: number; maxPerAddressPerMinute?: number } = {}) {
  const inboxDir = join(mkdtempSync(join(tmpdir(), 'hook-rl-')), 'inbox');
  let polled = 0;
  const server = await startWebhook({ port: 0, bind: '127.0.0.1', secret: SECRET, inboxDir, onJira: () => void polled++, ...over });
  closers.push(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: string, signed = true) =>
    fetch(base + path, { method: 'POST', body, headers: signed ? { 'x-factory-signature': sign(SECRET, body) } : {} });
  return { post, polled: () => polled };
}

describe('the webhook rate limit', () => {
  it('is not used up by unsigned requests: real events still get through after a flood of forged ones', async () => {
    const h = await start({ maxPerMinute: 2 });
    for (let i = 0; i < 40; i++) expect((await h.post('/jira', '{}', false)).status).toBe(401);
    expect((await h.post('/jira', '{"n":1}')).status).toBe(202);
    expect((await h.post('/jira', '{"n":2}')).status).toBe(202);
    expect((await h.post('/jira', '{"n":3}')).status).toBe(429);
    expect(h.polled()).toBe(2);
  });

  it('still has a high ceiling per address, so a flood from one place is turned away early', async () => {
    const h = await start({ maxPerMinute: 100, maxPerAddressPerMinute: 5 });
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) codes.push((await h.post('/jira', '{}', false)).status);
    expect(codes).toEqual([401, 401, 401, 401, 401, 429, 429]);
  });
});
