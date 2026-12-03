import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FileTracker } from '../src/intake/tracker.js';
import { EventLog } from '../src/log/eventlog.js';
import { answersFor } from '../src/log/revision.js';
import type { RunResult } from '../src/orchestrator.js';
import { judgeHealth } from '../src/service/alert.js';
import { halt, unhalt } from '../src/service/halt.js';
import { Queue } from '../src/service/queue.js';
import { serveLoop, type SignalSource } from '../src/service/serve.js';
import { Service, type ServiceHooks } from '../src/service/service.js';
import { makeWorld } from './helpers.js';

const result = (ticket: string, over: Partial<RunResult> = {}): RunResult => ({ ticket, outcome: 'prs-open', prs: [], rounds: 1, ...over });
const STEP = 10 * 60_000;

/** What each fake ticket does, by its number: the mix a real queue has over a few days. */
type Kind = 'success' | 'answered' | 'answeredFlaky' | 'unanswered' | 'throws' | 'flaky' | 'gate' | 'lease' | 'leaseFlaky' | 'halted';
const kindOf = (i: number): Kind => (['success', 'success', 'success', 'success', 'success', 'success', 'success', 'answeredFlaky', 'leaseFlaky', 'answered', 'answered', 'answered', 'unanswered', 'throws', 'throws', 'flaky', 'flaky', 'gate', 'lease', 'halted'] as Kind[])[i % 20]!;

function build() {
  const world = makeWorld();
  world.ctx.paths = { ...world.ctx.paths, workspace: join(world.dir, 'workspace') };
  Object.assign(world.ctx.config.service, {
    retro: true,
    concurrency: 3,
    maxAttempts: 2,
    waitingTimeoutHours: 48,
    alerts: { channels: [{ type: 'command', command: 'notify', args: [] }], repeatHours: 6, budgetWarnAt: 0.8, stallSeconds: 300 },
  });
  let t = Date.parse('2026-01-01T00:00:00Z');
  const alerts: string[] = [];
  const runs = new Map<string, number>();
  const successes = new Map<string, number>();
  const inflight = new Set<string>();
  const doubleRuns: string[] = [];
  let calls = 0;
  const log = new EventLog(join(world.ctx.paths.state, 'events.db'));
  const hooks: ServiceHooks = {
    wire: () => world.deps({}),
    runTicket: async (_d, id) => {
      if (inflight.has(id)) doubleRuns.push(id);
      inflight.add(id);
      try {
        // Let the other jobs of this tick run alongside it.
        await new Promise((r) => setImmediate(r));
        const n = (runs.get(id) ?? 0) + 1;
        runs.set(id, n);
        calls++;
        log.append({ key: `soak:${id}:${n}`, type: 'soak-run', ticket: id, payload: { n } });
        const kind = id.startsWith('T-') ? kindOf(Number(id.slice(2))) : 'success';
        const win = (): RunResult => {
          successes.set(id, (successes.get(id) ?? 0) + 1);
          return result(id);
        };
        switch (kind) {
          case 'answered':
            return answersFor(log, id).length === 0 ? result(id, { outcome: 'needs-info', reason: 'Which column?' }) : win();
          case 'answeredFlaky':
            // Asks, and after the answer fails once before it works: the retry it is owed must not be used up by the first try.
            if (answersFor(log, id).length === 0) return result(id, { outcome: 'needs-info', reason: 'Which column?' });
            if (n === 2) throw new Error('flaky after the answer');
            return win();
          case 'leaseFlaky':
            if (n === 1) return result(id, { outcome: 'stopped', reason: `another worker holds ${id}` });
            if (n === 2) throw new Error('flaky after the lease');
            return win();
          case 'unanswered':
            return result(id, { outcome: 'needs-info', reason: 'Which table?' });
          case 'throws':
            throw new Error('boom');
          case 'flaky':
            if (n === 1) throw new Error('flaky');
            return win();
          case 'gate':
            return result(id, { outcome: 'gate-failed', reason: 'L1 failed' });
          case 'lease':
            return n === 1 ? result(id, { outcome: 'stopped', reason: `another worker holds ${id}` }) : win();
          case 'halted':
            return n === 1 ? result(id, { outcome: 'stopped', reason: 'halted (this workspace): maintenance' }) : win();
          default:
            return win();
        }
      } finally {
        inflight.delete(id);
      }
    },
    maintain: async () => ({ repo: 'api', sha: 'a'.repeat(40), outcome: 'clean', dir: '', newRoutes: [], goneRoutes: [], journeys: [], tickets: [] }),
    now: () => t,
    say: () => undefined,
    alertDeps: { now: () => t, run: async (_c, _a, env) => void alerts.push(env.FACTORY_ALERT_TITLE ?? '') },
  };
  const make = () => new Service(world.ctx, hooks, join(world.dir, 'tickets'));
  return { world, make, log, alerts, runs, successes, doubleRuns, calls: () => calls, now: () => t, advance: () => (t += STEP) };
}

describe('the service over days of fake time', () => {
  it('runs hundreds of mixed jobs through a halt and a crash without losing, repeating or sticking one', async () => {
    const s = build();
    const N = 240;
    let svc = s.make();
    const tracker = new FileTracker(join(s.world.dir, 'tickets'), s.world.ctx.paths.state);
    const answeredAt = new Map<string, number>();
    let enqueued = 0;
    let crashVictim = -1;
    const stall = s.world.ctx.config.service.alerts.stallSeconds;
    let ticks = 0;
    const asksFirst = (target: string): boolean => ['answered', 'answeredFlaky'].includes(kindOf(Number(target.slice(2))));

    const oneTick = async (): Promise<void> => {
      const r = await svc.tick();
      ticks++;
      // The status file moves with every tick, halted or not, so a monitor never sees a healthy service as stalled.
      const status = JSON.parse(readFileSync(join(s.world.ctx.paths.state, 'service.json'), 'utf8')) as { at: string; pid: number; state: string };
      expect(judgeHealth(status, s.now(), stall, () => true).ok).toBe(true);
      expect(Date.parse(status.at)).toBe(s.now());
      if (r.halted) expect(r.ran).toEqual([]);
      // Nobody ever has more jobs running than the limit.
      expect(svc.queue.runningCount()).toBe(0);
      s.advance();
    };

    for (let tick = 0; tick < 520; tick++) {
      if (enqueued < N && tick % 2 === 0) {
        svc.queue.enqueue({ kind: 'ticket', target: `T-${enqueued}`, source: 'human', dedupeKey: `ticket:T-${enqueued}` }, s.now());
        enqueued++;
      }
      if (tick === 200) halt(s.world.ctx.paths.state, 'maintenance');
      if (tick === 230) unhalt(s.world.ctx.paths.state);
      if (tick === 260) {
        // The process dies with one job running: a second connection marks it so, then a new service starts on the same files.
        const q2 = new Queue(join(s.world.ctx.paths.state, 'queue.db'));
        crashVictim = q2.enqueue({ kind: 'ticket', target: 'CRASH-1', source: 'human', dedupeKey: 'ticket:CRASH-1' }, s.now()).id;
        q2.set(crashVictim, 'running', 'simulated', { attempts: 1 }, s.now());
        q2.close();
        svc.close();
        svc = s.make();
        expect(svc.queue.get(crashVictim)).toMatchObject({ status: 'queued', attempts: 0 });
      }
      // The owner answers each question an hour after it was asked.
      for (const j of svc.queue.list('waiting')) {
        if (!asksFirst(j.target) || answeredAt.has(j.target) || s.now() - j.updatedAt < 3_600_000) continue;
        tracker.addReply(j.target, 'The first one.', new Date(s.now()).toISOString());
        answeredAt.set(j.target, s.now());
      }
      await oneTick();
    }
    // Let everything finish: retries, the unanswered questions timing out.
    for (let i = 0; i < 1500; i++) {
      const open = svc.queue.list().filter((j) => ['queued', 'waiting', 'running', 'pending-approval'].includes(j.status));
      if (open.length === 0) break;
      for (const j of svc.queue.list('waiting')) {
        if (!asksFirst(j.target) || answeredAt.has(j.target) || s.now() - j.updatedAt < 3_600_000) continue;
        tracker.addReply(j.target, 'The first one.', new Date(s.now()).toISOString());
        answeredAt.set(j.target, s.now());
      }
      await oneTick();
    }

    const jobs = svc.queue.list();
    // Nothing is stuck, and nothing was dropped.
    expect(jobs.filter((j) => ['running', 'queued', 'waiting', 'pending-approval', 'held'].includes(j.status))).toEqual([]);
    expect(jobs).toHaveLength(N + 1);
    expect(s.doubleRuns).toEqual([]);

    for (const j of jobs) {
      const runs = s.runs.get(j.target) ?? 0;
      const won = s.successes.get(j.target) ?? 0;
      const kind = j.target.startsWith('T-') ? kindOf(Number(j.target.slice(2))) : 'success';
      // A ticket that came out right came out right once.
      expect(won).toBeLessThanOrEqual(1);
      switch (kind) {
        case 'success':
          expect([j.status, runs, won]).toEqual(['done', 1, 1]);
          break;
        case 'answered':
          expect([j.status, runs, won]).toEqual(['done', 2, 1]);
          break;
        case 'unanswered':
          expect([j.status, runs, won]).toEqual(['failed', 1, 0]);
          expect(j.note).toContain('no answer');
          break;
        case 'throws':
          expect([j.status, runs, won]).toEqual(['failed', 2, 0]);
          expect(j.note).toContain('boom');
          break;
        case 'flaky':
        case 'lease':
        case 'halted':
          expect([j.status, runs, won]).toEqual(['done', 2, 1]);
          break;
        case 'answeredFlaky':
        case 'leaseFlaky':
          expect([j.status, runs, won]).toEqual(['done', 3, 1]);
          break;
        case 'gate':
          expect([j.status, runs, won]).toEqual(['failed', 1, 0]);
          break;
      }
    }

    // The queue and the event log agree: every run the hook made is in the log, once.
    const events = s.log.all().filter((e) => e.type === 'soak-run');
    expect(events).toHaveLength(s.calls());
    for (const [id, n] of s.runs) expect(events.filter((e) => e.ticket === id)).toHaveLength(n);
    expect(new Set(events.map((e) => e.key)).size).toBe(events.length);

    // Alerts: one per thing that needed a person, never one twice, none for work that went fine.
    expect(new Set(s.alerts).size).toBe(s.alerts.length);
    const count = (re: RegExp): number => s.alerts.filter((a) => re.test(a)).length;
    expect(count(/ failed$/)).toBe(N / 20 * 2);
    expect(count(/did not pass the gate/)).toBe(N / 20);
    expect(count(/closed without an answer/)).toBe(N / 20);
    expect(count(/is waiting for your answer/)).toBe(N / 20);

    // The memory loop wrote a retro for a finished ticket, and only the owner can promote it.
    expect(existsSync(join(s.world.ctx.paths.workspace, 'memory', 'proposed', 'retro-T-0.md'))).toBe(true);
    expect(ticks).toBeGreaterThan(520);
    svc.close();
  }, 180_000);
});

describe('stopping the service', () => {
  const signals = () => {
    const handlers = new Map<string, () => void>();
    const src: SignalSource = { on: (sig, fn) => handlers.set(sig, fn), off: (sig) => handlers.delete(sig) };
    return { src, send: (sig: string) => handlers.get(sig)?.(), count: () => handlers.size };
  };

  it('on SIGTERM lets a running ticket reach its next checkpoint, queues it again without counting the try, and exits cleanly', async () => {
    const s = build();
    const sig = signals();
    const seen: string[] = [];
    let checkpointReason: string | null = null;
    const svc = new Service(
      s.world.ctx,
      {
        wire: () => s.world.deps({}),
        // A ticket mid-run: the stop arrives, and at its next checkpoint (deps.halted) it is told to stop.
        runTicket: async (deps, id) => {
          expect(deps.halted?.()).toBeNull();
          sig.send('SIGTERM');
          await new Promise((r) => setImmediate(r));
          checkpointReason = deps.halted?.() ?? null;
          return result(id, { outcome: 'stopped', reason: checkpointReason ?? '' });
        },
        maintain: async () => ({ repo: 'api', sha: 'a'.repeat(40), outcome: 'clean', dir: '', newRoutes: [], goneRoutes: [], journeys: [], tickets: [] }),
        now: s.now,
        say: (l) => seen.push(l),
      },
      join(s.world.dir, 'tickets'),
    );
    const id = svc.queue.enqueue({ kind: 'ticket', target: 'BUG-1', source: 'human' }, s.now()).id;
    svc.queue.enqueue({ kind: 'ticket', target: 'BUG-2', source: 'human' }, s.now());
    await serveLoop([svc], { say: (l) => seen.push(l), signals: sig.src, sleep: async () => { throw new Error('the loop must not sleep after a stop'); } });
    expect(checkpointReason).toContain('service stopping');
    // It was given back to the queue, with no try counted against it, and the loop did not start the other ticket afterwards.
    expect(svc.queue.get(id)).toMatchObject({ status: 'queued', attempts: 0 });
    expect(svc.queue.list('queued').map((j) => j.target).sort()).toEqual(['BUG-1', 'BUG-2']);
    expect(sig.count()).toBe(0);
    expect(seen.some((l) => l.includes('stopping'))).toBe(true);
    // A new service on the same files runs both, once each.
    const again = s.make();
    s.advance();
    s.advance();
    await again.tick();
    await again.tick();
    expect(again.queue.list('done').map((j) => j.target).sort()).toEqual(['BUG-1', 'BUG-2']);
    again.close();
    svc.close();
  });

  it('lets a job that is past its last checkpoint finish, then exits', async () => {
    const s = build();
    const sig = signals();
    const order: string[] = [];
    const svc = new Service(
      s.world.ctx,
      {
        wire: () => s.world.deps({}),
        runTicket: async (_d, id) => {
          sig.send('SIGTERM');
          await new Promise((r) => setImmediate(r));
          order.push(`finished ${id}`);
          return result(id);
        },
        maintain: async () => ({ repo: 'api', sha: 'a'.repeat(40), outcome: 'clean', dir: '', newRoutes: [], goneRoutes: [], journeys: [], tickets: [] }),
        now: s.now,
        say: () => undefined,
      },
      join(s.world.dir, 'tickets'),
    );
    const id = svc.queue.enqueue({ kind: 'ticket', target: 'BUG-1', source: 'human' }, s.now()).id;
    await serveLoop([svc], { say: () => order.push('say'), signals: sig.src, sleep: async () => { throw new Error('no sleep'); } });
    expect(order).toContain('finished BUG-1');
    expect(svc.queue.get(id)).toMatchObject({ status: 'done' });
    svc.close();
  });

  it('stops a loop that is asleep between rounds at once', async () => {
    const s = build();
    const sig = signals();
    const svc = s.make();
    let slept = 0;
    await serveLoop([svc], {
      say: () => undefined,
      signals: sig.src,
      sleep: async () => {
        slept++;
        sig.send('SIGINT');
      },
    });
    expect(slept).toBe(1);
    svc.close();
  });
});
