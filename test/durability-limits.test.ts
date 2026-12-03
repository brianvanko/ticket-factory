import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { emptyReceipt, Limits, type Receipt } from '../src/budget/limits.js';
import { EventLog } from '../src/log/eventlog.js';
import { Service } from '../src/service/service.js';
import { makeWorld } from './helpers.js';

const budgets = { perTicketUsd: 10, dailyUsd: 10, maxConcurrentAgents: 2, unknownRunCostUsd: 1 };
let n = 0;
const receipt = (cost: number): Receipt => ({ ...emptyReceipt('coder', 'm'), runId: `run-${++n}`, costUsd: cost });
const tick = () => new Promise<void>((r) => setTimeout(r, 15));

describe('the daily budget across runs that overlap', () => {
  it('does not let two runs each take the whole remainder: the second waits for the first, then gets what is left', async () => {
    const limits = new Limits(new EventLog(':memory:'), budgets);
    const started: string[] = [];
    const allowances: Record<string, number> = {};
    const a = limits.agentRun('A-1', async (max) => {
      started.push('A');
      allowances.A = max;
      await tick();
      await tick();
      return { receipt: receipt(4) };
    });
    await tick();
    const b = limits.agentRun('B-1', async (max) => {
      started.push('B');
      allowances.B = max;
      return { receipt: receipt(3) };
    });
    await Promise.all([a, b]);
    expect(started).toEqual(['A', 'B']); // B did not run while A held the rest of the day
    expect(allowances.A).toBe(10);
    expect(allowances.B).toBe(6); // 10 minus the 4 A spent
  });

  it('still lets a single run take the whole allowance, as before', async () => {
    const limits = new Limits(new EventLog(':memory:'), budgets);
    let seen = 0;
    await limits.agentRun('A-1', async (max) => {
      seen = max;
      return { receipt: receipt(1) };
    });
    expect(seen).toBe(10);
  });

  it('keeps the number of runs in flight at the concurrency cap, even when more are waiting', async () => {
    const limits = new Limits(new EventLog(':memory:'), { ...budgets, dailyUsd: 50, perTicketUsd: 5, maxConcurrentAgents: 2 });
    let inFlight = 0;
    let peak = 0;
    const run = (t: string) =>
      limits.agentRun(t, async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await tick();
        inFlight--;
        return { receipt: receipt(0.1) };
      });
    await Promise.all(['T-1', 'T-2', 'T-3', 'T-4', 'T-5'].map(run));
    expect(peak).toBe(2);
  });
});

describe('the service and its limits', () => {
  it('gives every job the same Limits, so the caps are shared by the tickets that run together', async () => {
    const world = makeWorld();
    const seen: unknown[] = [];
    const svc = new Service(
      world.ctx,
      {
        wire: () => world.deps({}),
        runTicket: async (d: { limits: unknown }, id: string) => {
          seen.push(d.limits);
          return { ticket: id, outcome: 'prs-open', prs: [], rounds: 1 };
        },
        maintain: async () => {
          throw new Error('unused');
        },
        campaignChecks: async () => [],
        now: () => Date.now(),
        say: () => undefined,
      } as never,
      join(world.dir, 'tickets'),
    );
    svc.queue.enqueue({ kind: 'ticket', target: 'BUG-1', source: 'human', needsApproval: false });
    svc.queue.enqueue({ kind: 'ticket', target: 'BUG-1', source: 'human', needsApproval: false, dedupeKey: 'second' });
    await svc.tick();
    await svc.tick();
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(new Set(seen).size).toBe(1);
  });
});
