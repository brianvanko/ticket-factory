import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { approve, newCampaign } from '../src/campaign/engine.js';
import { CampaignSchema } from '../src/campaign/model.js';
import { Queue } from '../src/service/queue.js';
import { Service } from '../src/service/service.js';
import { makeWorld } from './helpers.js';

const DAY = 86_400_000;
const campaign = CampaignSchema.parse({ id: 'MIG-1', title: 'Move', goal: 'Done.', repos: ['api'], steps: [{ title: 'One', task: 'Do it.', kind: 'chore' }] });

function service(clock: { t: number }) {
  const world = makeWorld();
  const svc = new Service(
    world.ctx,
    {
      wire: () => world.deps({}),
      runTicket: async (_d: unknown, id: string) => ({ ticket: id, outcome: 'prs-open', prs: [], rounds: 1 }),
      maintain: async () => {
        throw new Error('unused');
      },
      campaignChecks: async () => [],
      now: () => clock.t,
      say: () => undefined,
    } as never,
    join(world.dir, 'tickets'),
  );
  return { world, svc };
}

describe('a campaign step whose job is missing from the queue', () => {
  it('pauses the campaign with a plain reason instead of staying running forever', async () => {
    const clock = { t: Date.UTC(2026, 11, 2, 12) };
    const { svc } = service(clock);
    const c = newCampaign(campaign);
    approve(c);
    c.steps[0]!.status = 'running';
    c.steps[0]!.ticket = 'MIG1S1-1';
    c.steps[0]!.jobId = 999; // a queue restored from an older backup has no such job
    svc.campaigns.save(c);
    await svc.tick();
    const now = svc.campaigns.get('MIG-1')!;
    expect(now.status).toBe('paused');
    expect(now.pausedBecause).toMatch(/not in the queue/);
  });
});

describe('campaign step jobs and the daily limit on work the factory files for itself', () => {
  it('are not counted: the owner approved the campaign', () => {
    const q = new Queue(':memory:');
    q.enqueue({ kind: 'ticket', target: 'MIG1S1-1', source: 'self', needsApproval: false, dedupeKey: 'campaign:MIG-1:0:a1' }, 1000);
    expect(q.selfMadeSince(0)).toBe(0);
    q.enqueue({ kind: 'ticket', target: 'AUD-1', source: 'self', dedupeKey: 'audit:1' }, 1000);
    q.enqueue({ kind: 'ticket', target: 'AUD-2', source: 'self' }, 1000);
    expect(q.selfMadeSince(0)).toBe(2);
  });
});

describe('pruning finished jobs', () => {
  it('removes done, failed and rejected jobs older than the limit, and keeps the rest', () => {
    const q = new Queue(':memory:');
    const old = 1_000_000;
    const now = old + 40 * DAY;
    const a = q.enqueue({ kind: 'ticket', target: 'A-1', source: 'human' }, old).id;
    const b = q.enqueue({ kind: 'ticket', target: 'B-1', source: 'human' }, old).id;
    const c = q.enqueue({ kind: 'ticket', target: 'C-1', source: 'human' }, old).id;
    const d = q.enqueue({ kind: 'ticket', target: 'D-1', source: 'human' }, old).id;
    const e = q.enqueue({ kind: 'ticket', target: 'E-1', source: 'human' }, now - DAY).id;
    q.set(a, 'done', '', {}, old);
    q.set(b, 'failed', '', {}, old);
    q.set(c, 'rejected', '', {}, old);
    q.set(d, 'held', '', {}, old); // still active: never pruned
    q.set(e, 'done', '', {}, now - DAY); // recent
    expect(q.prune(30 * DAY, now)).toBe(3);
    expect(q.list().map((j) => j.target).sort()).toEqual(['D-1', 'E-1']);
  });

  it('keeps the newest job of each kind and target, so a long schedule still knows when it last ran', () => {
    const q = new Queue(':memory:');
    const old = 1_000_000;
    const id = q.enqueue({ kind: 'backup', target: 'workspace', source: 'self', needsApproval: false }, old).id;
    q.set(id, 'done', '', {}, old);
    expect(q.prune(30 * DAY, old + 90 * DAY)).toBe(0);
    expect(q.lastCreated('backup', 'workspace')).toBe(old);
  });

  it('is done by the service once a day', async () => {
    const clock = { t: Date.UTC(2026, 11, 2, 12) };
    const { svc } = service(clock);
    const id = svc.queue.enqueue({ kind: 'ticket', target: 'OLD-1', source: 'human', needsApproval: false }, clock.t - 40 * DAY).id;
    svc.queue.set(id, 'done', '', {}, clock.t - 40 * DAY);
    svc.queue.enqueue({ kind: 'ticket', target: 'OLD-1', source: 'human', needsApproval: false }, clock.t - 1000); // a newer job for the same target keeps its own row
    await svc.tick();
    expect(svc.queue.list().some((j) => j.id === id)).toBe(false);
  });
});

describe('a job held only for the daily budget', () => {
  it('goes back in the queue on the next UTC day, and a job held for another reason stays held', async () => {
    const clock = { t: Date.UTC(2026, 11, 2, 22) };
    const { svc } = service(clock);
    const daily = svc.queue.enqueue({ kind: 'ticket', target: 'D-1', source: 'human', needsApproval: false }, clock.t).id;
    const other = svc.queue.enqueue({ kind: 'ticket', target: 'O-1', source: 'human', needsApproval: false }, clock.t).id;
    svc.queue.set(daily, 'held', "the factory has spent $50.00 of today's $50 budget", { data: { holdReason: 'daily-budget', heldDay: '2026-12-02' } }, clock.t);
    svc.queue.set(other, 'held', 'the ticket budget is used up', {}, clock.t);
    await svc.tick(); // the same day
    expect(svc.queue.get(daily)!.status).toBe('held');
    clock.t = Date.UTC(2026, 11, 3, 0, 5); // five minutes into the next UTC day
    await svc.tick();
    expect(['queued', 'running', 'done']).toContain(svc.queue.get(daily)!.status);
    expect(svc.queue.get(other)!.status).toBe('held');
  });
});
