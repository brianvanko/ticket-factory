import { randomUUID } from 'node:crypto';
import type { FactoryConfig } from '../config.js';
import type { EventLog } from '../log/eventlog.js';
import type { ProxyLedger } from './ledger.js';

/** One per agent run: what it cost and how well prompt caching worked. */
export interface Receipt {
  runId: string;
  role: 'investigator' | 'coder' | 'reviewer' | 'discoverer' | 'explorer' | 'sealed-drafter';
  repo?: string;
  model: string;
  ok: boolean;
  durationMs: number;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  /** Cache reads as a share of all input tokens. Read it rather than assume caching works. */
  cacheReadShare: number;
  costUsd: number;
  /** Why the run failed, when it did. For example an API error. */
  error?: string;
}

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
}

/**
 * What a run has cost so far, from the token counts seen in its stream.
 * An estimate: it is used to stop a run early, never as the recorded cost of a finished one.
 */
export function estimateCostUsd(usage: Usage, model: string, pricing: FactoryConfig['pricing']): number {
  const rates = Object.values(pricing);
  const price =
    pricing[model] ??
    // Unknown model: assume the dearest listed rate, so the estimate errs towards stopping early.
    (rates.length ? rates.reduce((a, b) => (b.output > a.output ? b : a)) : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  return (usage.input * price.input + usage.output * price.output + usage.cacheRead * price.cacheRead + usage.cacheCreation * price.cacheWrite) / 1_000_000;
}

export class BudgetExceeded extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BudgetExceeded';
  }
}

export function emptyReceipt(role: Receipt['role'], model: string, repo?: string): Receipt {
  return {
    runId: randomUUID(),
    role,
    repo,
    model,
    ok: true,
    durationMs: 0,
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    cacheReadShare: 0,
    costUsd: 0,
  };
}

/**
 * Spend and concurrency limits, enforced in code before any model runs.
 * When a budget is spent only the factory stops; nothing else depends on it.
 */
export class Limits {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  /** What each run in flight was promised, so that runs overlapping in time cannot each take the whole of today's remainder. */
  private readonly promised = new Map<symbol, number>();

  /**
   * Spend is read, never held: the totals come from the event log (receipts) and, when given, from the model proxy's own
   * ledger, which counts every call the proxy forwarded, including ones no receipt covers (an agent that skipped Claude
   * Code, a run that died before reporting). The larger figure wins, so a `Limits` made fresh for each job sees the same
   * persisted totals as one made earlier, and neither source can understate the other.
   */
  constructor(
    private readonly log: EventLog,
    private readonly budgets: FactoryConfig['budgets'],
    private readonly proxyLedger: () => ProxyLedger | null = () => null,
  ) {}

  ticketSpend(ticket: string): number {
    const logged = this.log
      .all(ticket)
      .filter((e) => e.type === 'receipt')
      .reduce((sum, e) => sum + Number((e.payload as Receipt).costUsd ?? 0), 0);
    return Math.max(logged, this.proxyLedger()?.tickets[ticket] ?? 0);
  }

  dailySpend(now = new Date()): number {
    const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
    const logged = this.log.byType<Receipt>('receipt', dayStart).reduce((sum, e) => sum + Number(e.payload.costUsd ?? 0), 0);
    const ledger = this.proxyLedger();
    const proxied = ledger && ledger.day === dayStart.slice(0, 10) ? ledger.usd + ledger.inflightUsd : 0;
    return Math.max(logged, proxied);
  }

  /** Throws if another agent run is not allowed for this ticket right now. */
  check(ticket: string): void {
    const spent = this.ticketSpend(ticket);
    if (spent >= this.budgets.perTicketUsd) {
      throw new BudgetExceeded(`ticket ${ticket} has spent $${spent.toFixed(2)} of its $${this.budgets.perTicketUsd} budget; for one run, a larger one: factory resume ${ticket} --budget <usd>)`);
    }
    const day = this.dailySpend();
    if (day >= this.budgets.dailyUsd) {
      throw new BudgetExceeded(`the factory has spent $${day.toFixed(2)} of today's $${this.budgets.dailyUsd} budget`);
    }
  }

  /** What one more agent run on this ticket may spend before it must be stopped, after what runs already in flight were promised. */
  allowance(ticket: string): number {
    const inFlight = [...this.promised.values()].reduce((a, b) => a + b, 0);
    return Math.max(0, Math.min(this.budgets.perTicketUsd - this.ticketSpend(ticket), this.budgets.dailyUsd - this.dailySpend() - inFlight));
  }

  record(ticket: string, receipt: Receipt): void {
    this.log.append({ key: `receipt:${receipt.runId}`, type: 'receipt', ticket, payload: receipt });
  }

  /**
   * Checks the budget, waits for a concurrency slot, runs the agent, and records its receipt.
   * The run is told how much it may spend; a runner that can watch its own cost stops when it gets there.
   * A run in flight is promised its allowance until it ends. Another run that would only get what is left of the day after
   * that promise waits for the earlier run to finish, so overlapping runs cannot overspend the day between them. This holds
   * for the runs that share this object: the service gives every job the same one.
   */
  async agentRun<T extends { receipt: Receipt }>(ticket: string, fn: (maxCostUsd: number) => Promise<T>): Promise<T> {
    let allowance = 0;
    for (;;) {
      this.check(ticket); // also re-checks after a wait: the budget may have been spent meanwhile
      if (this.active < this.budgets.maxConcurrentAgents) {
        allowance = this.allowance(ticket);
        // With nothing else in flight an allowance of 0 is a real stop, which the runner handles as it always has.
        if (allowance > 0 || this.promised.size === 0) break;
      }
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    const token = Symbol('run');
    this.promised.set(token, allowance);
    this.active++;
    try {
      const result = await fn(allowance);
      this.record(ticket, result.receipt);
      return result;
    } finally {
      this.promised.delete(token);
      this.active--;
      // Every waiter looks again: a finished run frees a slot and also the part of the day it was promised.
      for (const wake of this.waiting.splice(0)) wake();
    }
  }
}
