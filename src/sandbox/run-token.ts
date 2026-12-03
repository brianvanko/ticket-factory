import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The key an agent container holds in place of the real API key. It is not a credential for the API: only the model proxy
 * accepts it, and it names the ticket it was minted for and expires. The proxy meters and caps spend per ticket from it, so
 * an agent that calls the API directly is counted against its own ticket, and a token that leaks out of one run is useless
 * for another ticket and after its expiry.
 *
 * Format: `factory-run.<ticket, base64url>.<expiry, ms since epoch>.<hmac-sha256 of "ticket.expiry", hex>`.
 */
const PREFIX = 'factory-run';

/** The signing secret, created on first use. It lives in the state directory, readable by the owner only. */
export function proxySecret(stateDir: string): string {
  const file = join(stateDir, 'proxy-secret');
  if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  mkdirSync(stateDir, { recursive: true });
  const secret = randomBytes(32).toString('hex');
  writeFileSync(file, secret, { mode: 0o600, flag: 'wx' });
  return secret;
}

const sign = (secret: string, ticket: string, expiry: number): string => createHmac('sha256', secret).update(`${ticket}.${expiry}`).digest('hex');

export function mintRunToken(secret: string, ticket: string, ttlMs: number, now = Date.now()): string {
  const expiry = now + ttlMs;
  return `${PREFIX}.${Buffer.from(ticket).toString('base64url')}.${expiry}.${sign(secret, ticket, expiry)}`;
}

/** Mirrors the check in docker/model-proxy/proxy.mjs, for tests. Returns the ticket, or null. */
export function checkRunToken(secret: string, token: string, now = Date.now()): string | null {
  const [prefix, enc, exp, mac] = token.split('.');
  if (prefix !== PREFIX || !enc || !exp || !mac) return null;
  const ticket = Buffer.from(enc, 'base64url').toString('utf8');
  const expiry = Number(exp);
  if (!Number.isFinite(expiry) || expiry < now) return null;
  return sign(secret, ticket, expiry) === mac ? ticket : null;
}
