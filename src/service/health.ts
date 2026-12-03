import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readProxyLedger } from '../budget/ledger.js';
import { Limits } from '../budget/limits.js';
import type { Context } from '../config.js';
import { EventLog } from '../log/eventlog.js';
import { readQueueSummary, type QueueSummary } from './queue.js';

export interface HealthExtras {
  queue: QueueSummary | null;
  spentUsd: number;
  dailyUsd: number;
  /** Set by the service when Docker (or its credential helper) has stopped answering. */
  dockerNote?: string;
}

/** What an owner checks first: how much is waiting, how long someone has been waited on, what failed lately, what today has cost. Read-only. */
export function collectHealthExtras(ctx: Context, now = Date.now()): HealthExtras {
  const queue = readQueueSummary(join(ctx.paths.state, 'queue.db'), now);
  const log = new EventLog(join(ctx.paths.state, 'events.db'));
  try {
    const spentUsd = new Limits(log, ctx.config.budgets, () => readProxyLedger(ctx.paths.state)).dailySpend(new Date(now));
    let dockerNote: string | undefined;
    try {
      const file = join(ctx.paths.state, 'service.json');
      if (existsSync(file)) dockerNote = (JSON.parse(readFileSync(file, 'utf8')) as { dockerNote?: string }).dockerNote;
    } catch {
      /* an unreadable status file is reported by the health check itself */
    }
    return { queue, spentUsd, dailyUsd: ctx.config.budgets.dailyUsd, ...(dockerNote ? { dockerNote } : {}) };
  } finally {
    log.close();
  }
}

const hours = (ms: number): string => (ms < 3_600_000 ? `${Math.max(1, Math.round(ms / 60_000))} min` : `${(ms / 3_600_000).toFixed(1)} h`);

export function renderHealthExtras(h: HealthExtras): string[] {
  const out: string[] = [];
  if (!h.queue) out.push('queue: no queue file yet');
  else {
    const by = Object.entries(h.queue.byStatus)
      .map(([k, v]) => `${v} ${k}`)
      .join(', ');
    out.push(`queue: ${h.queue.depth} to do${by ? ` (${by})` : ''}`);
    out.push(h.queue.oldestWaitingMs === null ? 'waiting for an answer: nothing' : `waiting for an answer: oldest is ${h.queue.oldestWaitingTarget} for ${hours(h.queue.oldestWaitingMs)}`);
    out.push(`failed in the last 24 hours: ${h.queue.failedLast24h}`);
  }
  out.push(`spent today: $${h.spentUsd.toFixed(2)} of $${h.dailyUsd}`);
  if (h.dockerNote) out.push(`docker: ${h.dockerNote}`);
  return out;
}
