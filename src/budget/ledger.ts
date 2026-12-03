import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** What the model proxy has written about spend: the day's total and each ticket's total, in dollars. */
export interface ProxyLedger {
  day: string;
  usd: number;
  /** Requests in flight, at their reserved (worst-case) cost. Counted as spent: they may be billed. */
  inflightUsd: number;
  tickets: Record<string, number>;
}

/** The proxy's ledger file for a workspace's state folder (see `proxyLedgerFile` in sandbox/launcher.ts). */
export const ledgerPath = (stateDir: string): string => join(stateDir, 'proxy-ledger', 'ledger.json');

/** Reads the ledger the proxy keeps, or null when there is none (the proxy has not run) or it cannot be read. */
export function readProxyLedger(stateDir: string): ProxyLedger | null {
  const file = ledgerPath(stateDir);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as {
      day?: string;
      usd?: number;
      tickets?: Record<string, { usd?: number }>;
      inflight?: Record<string, { usd?: number }>;
    };
    return {
      day: String(raw.day ?? ''),
      usd: Number(raw.usd) || 0,
      inflightUsd: Object.values(raw.inflight ?? {}).reduce((n, r) => n + (Number(r.usd) || 0), 0),
      tickets: Object.fromEntries(Object.entries(raw.tickets ?? {}).map(([k, v]) => [k, Number(v.usd) || 0])),
    };
  } catch {
    return null;
  }
}
