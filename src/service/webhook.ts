import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { AlertSchema } from './triggers.js';

const MAX_BODY = 64 * 1024;

export interface WebhookOptions {
  port: number;
  bind: string;
  /** Shared signing key. Every request must carry an HMAC-SHA256 of its exact body made with it. */
  secret: string;
  /** Where an accepted alert is written: the workspace's inbox, which the `inbox` trigger turns into a ticket awaiting approval. */
  inboxDir: string;
  /** Called when a Jira event arrives: poll the backlog now. The payload itself is never used. */
  onJira: () => void;
  /** Signed requests per minute. Only a request that passed the signature check counts against it. */
  maxPerMinute?: number;
  /** Requests of any kind per minute from one address, checked before the body is read. Much higher than `maxPerMinute`. */
  maxPerAddressPerMinute?: number;
  now?: () => number;
  say?: (line: string) => void;
}

/** `sha256=<hex>` of the body, the format GitHub and Jira Cloud use. */
export const sign = (secret: string, body: string | Buffer): string => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

export function signatureOk(secret: string, body: Buffer, header: string | undefined): boolean {
  if (!header) return false;
  const want = Buffer.from(sign(secret, body));
  const got = Buffer.from(header.trim());
  return want.length === got.length && timingSafeEqual(want, got);
}

/**
 * A small receiver for alerts and Jira events. It is a way to be told sooner, not a way to give orders:
 *  - POST /alert: an error alert. It becomes a file in the inbox, so it goes through the same limits, cleaning and owner
 *    approval as any alert the factory files for itself.
 *  - POST /jira: "something changed". It only makes the service look at the labelled backlog now. The body is ignored.
 * Every request must be signed with the shared secret, the body is capped at 64 KB, and the rate is limited. It listens on
 * 127.0.0.1 unless told otherwise; put a tunnel or a reverse proxy with TLS in front of it to reach it from outside.
 */
export function startWebhook(o: WebhookOptions): Promise<Server> {
  if (!o.secret || o.secret.length < 16) return Promise.reject(new Error('the webhook secret must be at least 16 characters'));
  const hits: number[] = []; // signed requests only
  const byAddress = new Map<string, number[]>(); // every request, to turn a flood from one place away early
  const now = o.now ?? Date.now;
  const server = createServer((req, res) => {
    const reply = (status: number, text: string): void => {
      res.writeHead(status, { 'content-type': 'text/plain' });
      res.end(text);
    };
    if (req.method !== 'POST') return reply(405, 'POST only');
    const path = (req.url ?? '').split('?')[0];
    if (path !== '/alert' && path !== '/jira') return reply(404, 'not found');
    // Unsigned requests must not use up the budget of real ones, so the budget is spent after the signature check. A much higher
    // limit per address still stops one place from sending requests without end.
    const t = now();
    const from = req.socket.remoteAddress ?? 'unknown';
    const seen = (byAddress.get(from) ?? []).filter((x) => t - x <= 60_000);
    if (seen.length >= (o.maxPerAddressPerMinute ?? 600)) return reply(429, 'slow down');
    seen.push(t);
    byAddress.set(from, seen);
    if (byAddress.size > 5_000) for (const [k, v] of byAddress) if (v.every((x) => t - x > 60_000)) byAddress.delete(k);
    const chunks: Buffer[] = [];
    let size = 0;
    let dropped = false;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        dropped = true;
        reply(413, 'too large');
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (dropped) return;
      const body = Buffer.concat(chunks);
      const header = (req.headers['x-factory-signature'] ?? req.headers['x-hub-signature-256'] ?? req.headers['x-hub-signature']) as string | undefined;
      if (!signatureOk(o.secret, body, header)) return reply(401, 'bad signature');
      const t2 = now();
      while (hits.length && t2 - hits[0]! > 60_000) hits.shift();
      if (hits.length >= (o.maxPerMinute ?? 30)) return reply(429, 'slow down');
      hits.push(t2);
      if (path === '/jira') {
        o.onJira();
        o.say?.('webhook: a Jira event arrived; polling the backlog now');
        return reply(202, 'ok');
      }
      let parsed;
      try {
        parsed = AlertSchema.parse(JSON.parse(body.toString('utf8')));
      } catch {
        return reply(400, 'not an alert: need { "title": "...", "body": "...", "source": "..." }');
      }
      mkdirSync(o.inboxDir, { recursive: true });
      const name = `webhook-${createHash('sha256').update(body).digest('hex').slice(0, 12)}.json`;
      writeFileSync(join(o.inboxDir, name), JSON.stringify(parsed, null, 2));
      o.say?.(`webhook: alert "${parsed.title.slice(0, 60)}" saved to the inbox`);
      return reply(202, 'ok');
    });
    req.on('error', () => undefined);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port, o.bind, () => resolve(server));
  });
}
