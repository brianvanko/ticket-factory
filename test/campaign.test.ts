import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeRunner } from '../src/agents/fake-runner.js';
import { accept, approve, currentStep, doneByHand, finish, needsRehearsal, newCampaign, next, recordRehearsal, redo, resume, stepTicket, stepTicketId } from '../src/campaign/engine.js';
import { CampaignSchema, type Campaign } from '../src/campaign/model.js';
import { CampaignStore } from '../src/campaign/store.js';
import { TicketSchema } from '../src/intake/tracker.js';
import { PlanSchema } from '../src/plan/schema.js';
import { normalizePlan } from '../src/plan/dag.js';
import { runTicket } from '../src/orchestrator.js';
import { Service } from '../src/service/service.js';
import { makeWorld } from './helpers.js';

const campaign = (over: Partial<Campaign> = {}): Campaign =>
  CampaignSchema.parse({
    id: 'MIG-1',
    title: 'Move to the new client',
    goal: 'No code calls the old client.',
    repos: ['api'],
    invariants: [{ name: 'tests', repo: 'api', command: 'true' }],
    doneChecks: [{ name: 'no old client', repo: 'api', command: 'true' }],
    steps: [
      { title: 'Add the new client beside the old', task: 'Add it.' },
      { title: 'Switch the callers', task: 'Switch them.' },
      { title: 'Backfill the table', task: 'A person runs the backfill.', irreversible: true, rehearse: true },
      { title: 'Delete the old client', task: 'Delete it.' },
    ],
    ...over,
  });

describe('campaign engine', () => {
  it('walks the steps in order, with the owner at every checkpoint and a person at the irreversible one', () => {
    const s = newCampaign(campaign());
    expect(next(s)).toMatchObject({ do: 'person' });
    approve(s);
    expect(next(s)).toEqual({ do: 'start', step: 0 });
    s.steps[0]!.status = 'running';
    expect(next(s)).toMatchObject({ do: 'wait' });
    s.steps[0]!.status = 'in-review';
    expect(next(s)).toMatchObject({ do: 'person' });
    expect(accept(s)).toBe(0);
    expect(next(s)).toEqual({ do: 'start', step: 1 });
    s.steps[1]!.status = 'in-review';
    accept(s);
    // Step 3 is irreversible: never started by the factory.
    const n = next(s);
    expect(n).toMatchObject({ do: 'person' });
    expect((n as { why: string }).why).toContain('irreversible');
    expect(() => accept(s)).toThrow(/no step waiting/);
    // A person cannot be the first to try it: the step is done by hand only after its rehearsal passed.
    expect(() => doneByHand(s)).toThrow(/rehearsal/);
    recordRehearsal(s, 2, { ok: true, at: new Date().toISOString(), detail: 'passed on the synthetic seed' });
    expect(doneByHand(s)).toBe(2);
    expect(next(s)).toEqual({ do: 'start', step: 3 });
    s.steps[3]!.status = 'in-review';
    accept(s);
    expect(currentStep(s)).toBe(-1);
    expect(next(s)).toEqual({ do: 'finish' });
    finish(s);
    expect(s.status).toBe('done');
  });

  it('writes a valid ticket for each step, with the goal, the earlier steps and the invariants', () => {
    const s = newCampaign(campaign());
    approve(s);
    s.steps[0]!.status = 'accepted';
    s.steps[0]!.ticket = 'MIG1S1-1';
    const t = TicketSchema.parse(stepTicket(s, 1));
    expect(t.id).toBe(stepTicketId('MIG-1', 1));
    expect(t.id).toBe('MIG1S2-1');
    expect(t.description).toContain('Switch them.');
    expect(t.description).toContain('Add the new client beside the old: accepted (MIG1S1-1)');
    expect(t.description).toContain('No code calls the old client.');
    expect(t.description).toContain('must still exit 0');
    expect(t.labels).toContain('campaign:MIG-1');
  });

  it('restarts a failed step when the owner resumes', () => {
    const s = newCampaign(campaign());
    approve(s);
    s.steps[0]!.status = 'failed';
    s.status = 'paused';
    resume(s);
    expect(s.steps[0]!.status).toBe('pending');
    expect(s.status).toBe('running');
  });

  it('gives a resumed failed step a new ticket, so its recorded failure is not replayed', () => {
    const s = newCampaign(campaign());
    approve(s);
    expect(stepTicket(s, 0).id).toBe('MIG1S1-1');
    for (const expected of ['MIG1S1-2', 'MIG1S1-3']) {
      s.steps[0]!.status = 'failed';
      s.status = 'paused';
      resume(s);
      expect(s.steps[0]!.attempt).toBe(Number(expected.slice(-1)));
      expect(stepTicket(s, 0).id).toBe(expected);
    }
    // Other steps keep their own numbering.
    expect(stepTicket(s, 1).id).toBe('MIG1S2-1');
  });

  it('sends an in-review step back as a new attempt when its pull request was closed, and refuses otherwise', () => {
    const s = newCampaign(campaign());
    approve(s);
    expect(() => redo(s)).toThrow(/no step waiting for review/);
    s.steps[0]!.status = 'in-review';
    redo(s);
    expect(s.steps[0]!.status).toBe('pending');
    expect(stepTicket(s, 0).id).toBe('MIG1S1-2');
  });

  it('stores a campaign as one file and reads it back', () => {
    const store = new CampaignStore(mkdtempSync(join(tmpdir(), 'camp-')));
    store.save(newCampaign(campaign()));
    expect(store.list().map((s) => s.campaign.id)).toEqual(['MIG-1']);
    expect(store.get('MIG-1')!.steps).toHaveLength(4);
    expect(store.get('NOPE-1')).toBeUndefined();
  });
});

describe('a plan that proposes a campaign', () => {
  const body = { ticket: 'MIG-2', kind: 'chore', summary: 'Move to the new client', repos: [], campaign: { repos: ['api'], goal: 'g', steps: [{ title: 't', task: 'x' }] } };

  it('needs no repos and no build-only fields, and cannot also change code or ask a question', () => {
    expect(() => PlanSchema.parse(body)).not.toThrow();
    expect(() => PlanSchema.parse({ ...body, repos: [{ name: 'api', task: 'x' }] })).toThrow(/must leave repos empty/);
    expect(() => PlanSchema.parse({ ...body, needsInfo: 'q' })).toThrow();
  });

  it('is checked against the service map', () => {
    const world = makeWorld();
    const plan = PlanSchema.parse(body);
    expect(() => normalizePlan(plan, world.ctx.serviceMap)).not.toThrow();
    expect(() => normalizePlan(PlanSchema.parse({ ...body, campaign: { ...body.campaign, repos: ['nope'] } }), world.ctx.serviceMap)).toThrow(/not in the service map/);
    expect(() => normalizePlan(PlanSchema.parse({ ...body, campaign: { ...body.campaign, invariants: [{ name: 'x', repo: 'web', command: 'true' }] } }), world.ctx.serviceMap)).toThrow(/not one of the campaign's repos/);
  });

  it('is saved as a draft by the orchestrator, with nothing coded and no pull request', async () => {
    const world = makeWorld();
    const deps = world.deps({});
    const runner = new FakeRunner({ plan: { ...body, ticket: 'BUG-1' }, patches: world.patches });
    const result = await runTicket({ ...deps, runner }, 'BUG-1');
    expect(result.outcome).toBe('campaign-drafted');
    expect(deps.codehost.all('api')).toHaveLength(0);
    expect(runner.calls.map((c) => c.role)).toEqual(['investigator']);
    const saved = new CampaignStore(join(world.ctx.paths.state, 'campaigns')).get('BUG-1')!;
    expect(saved.status).toBe('draft');
    expect(saved.campaign.steps).toHaveLength(1);
    expect(deps.tracker.comments('BUG-1')[0]!.body).toContain('factory campaign approve BUG-1');
  });
});

describe('the service and a campaign', () => {
  it('queues each step as a ticket, waits for the owner at every checkpoint, pauses on a failure and finishes after the done checks', async () => {
    const world = makeWorld();
    const ticketsDir = join(world.dir, 'tickets');
    let doneChecksPass = true;
    const svc = new Service(
      world.ctx,
      {
        wire: () => world.deps({}),
        runTicket: async (_d, id) => ({ ticket: id, outcome: 'prs-open', prs: [], rounds: 1 }),
        maintain: async () => { throw new Error('unused'); },
        campaignChecks: async () => [{ name: 'c', repo: 'api', ok: doneChecksPass, detail: doneChecksPass ? 'holds' : 'exit 1' }],
        now: () => Date.now(),
      },
      ticketsDir,
    );
    const c = newCampaign(campaign({ steps: [{ title: 'one', task: 'a', kind: 'chore', irreversible: false, rehearse: false, dependsOn: [] }, { title: 'two', task: 'b', kind: 'chore', irreversible: false, rehearse: false, dependsOn: [] }] }));
    approve(c);
    svc.campaigns.save(c);

    await svc.tick(); // starts step 1: ticket file and a queued job
    expect(JSON.parse(readFileSync(join(ticketsDir, 'MIG1S1-1.json'), 'utf8')).title).toContain('Step 1 of 2');
    expect(svc.campaigns.get('MIG-1')!.steps[0]!.status).toBe('running');
    await svc.tick(); // the job runs and finishes; the step moves to review
    await svc.tick();
    expect(svc.campaigns.get('MIG-1')!.steps[0]!.status).toBe('in-review');
    // Nothing more starts until the owner accepts the step.
    await svc.tick();
    expect(svc.campaigns.get('MIG-1')!.steps[1]!.status).toBe('pending');
    const mid = svc.campaigns.get('MIG-1')!;
    accept(mid);
    svc.campaigns.save(mid);
    await svc.tick();
    expect(svc.campaigns.get('MIG-1')!.steps[1]!.ticket).toBe('MIG1S2-1');
    await svc.tick();
    await svc.tick();
    const late = svc.campaigns.get('MIG-1')!;
    expect(late.steps[1]!.status).toBe('in-review');
    accept(late);
    svc.campaigns.save(late);
    doneChecksPass = false;
    await svc.tick();
    expect(svc.campaigns.get('MIG-1')).toMatchObject({ status: 'paused' });
    expect(svc.campaigns.get('MIG-1')!.pausedBecause).toContain('done check fails');
    const paused = svc.campaigns.get('MIG-1')!;
    resume(paused);
    svc.campaigns.save(paused);
    doneChecksPass = true;
    await svc.tick();
    expect(svc.campaigns.get('MIG-1')!.status).toBe('done');
  });

  it('pauses the campaign when a step fails, and when it reaches a step only a person may do', async () => {
    const world = makeWorld();
    const svc = new Service(
      world.ctx,
      {
        wire: () => world.deps({}),
        runTicket: async (_d, id) => ({ ticket: id, outcome: 'gate-failed', reason: 'L1 failed', prs: [], rounds: 1 }),
        maintain: async () => { throw new Error('unused'); },
        campaignChecks: async () => [],
        now: () => Date.now(),
      },
      join(world.dir, 'tickets'),
    );
    const failing = newCampaign(campaign({ id: 'MIG-3', steps: [{ title: 'one', task: 'a', kind: 'chore', irreversible: false, rehearse: false, dependsOn: [] }] }));
    approve(failing);
    svc.campaigns.save(failing);
    await svc.tick();
    await svc.tick();
    await svc.tick();
    expect(svc.campaigns.get('MIG-3')).toMatchObject({ status: 'paused' });
    expect(svc.campaigns.get('MIG-3')!.steps[0]!.status).toBe('failed');

    const hands = newCampaign(campaign({ id: 'MIG-4', steps: [{ title: 'backfill', task: 'a person does it', kind: 'chore', irreversible: true, rehearse: true, dependsOn: [] }] }));
    approve(hands);
    svc.campaigns.save(hands);
    await svc.tick();
    expect(svc.campaigns.get('MIG-4')!.status).toBe('paused');
    expect(svc.campaigns.get('MIG-4')!.pausedBecause).toContain('irreversible');
    expect(existsTicket(world.dir, 'MIG4S1-1')).toBe(false);
  });
});

const existsTicket = (dir: string, id: string): boolean => {
  try {
    readFileSync(join(dir, 'tickets', `${id}.json`));
    return true;
  } catch {
    return false;
  }
};

describe('rehearsal of a campaign step', () => {
  const stepOf = (over: Record<string, unknown> = {}) => ({ title: 'backfill', task: 'A person runs it and checks the count.', kind: 'chore' as const, irreversible: true, rehearse: true, dependsOn: [], ...over });

  it('keeps a failed rehearsal from being done by hand, and lets a passing one through', () => {
    const s = newCampaign(campaign({ id: 'MIG-5', steps: [stepOf()] }));
    approve(s);
    expect(needsRehearsal(s, 0)).toBe(true);
    recordRehearsal(s, 0, { ok: false, at: 'now', detail: 'exit 1: row count differs' });
    expect(needsRehearsal(s, 0)).toBe(true);
    expect(() => doneByHand(s)).toThrow(/last one failed: exit 1: row count differs/);
    expect((next(s) as { why: string }).why).toContain('the rehearsal failed');
    recordRehearsal(s, 0, { ok: true, at: 'later', detail: 'passed on the synthetic seed' });
    expect(needsRehearsal(s, 0)).toBe(false);
    expect((next(s) as { why: string }).why).toContain('rehearsed on the synthetic seed: passed');
    expect(doneByHand(s)).toBe(0);
  });

  it('does not accept a reversible step marked for rehearsal until it has passed', () => {
    const s = newCampaign(campaign({ id: 'MIG-6', steps: [stepOf({ irreversible: false, task: 'Rename it. Done when: no old name remains.' })] }));
    approve(s);
    s.steps[0]!.status = 'in-review';
    expect(() => accept(s)).toThrow(/has not passed/);
    recordRehearsal(s, 0, { ok: true, at: 'now', detail: 'ok' });
    expect(accept(s)).toBe(0);
  });

  it('runs the rehearsal before it asks a person, records it, and says what it found', async () => {
    const world = makeWorld();
    const runs: number[] = [];
    const svc = new Service(
      world.ctx,
      {
        wire: () => world.deps({}),
        runTicket: async (_d, id) => ({ ticket: id, outcome: 'prs-open', prs: [], rounds: 1 }),
        maintain: async () => { throw new Error('unused'); },
        campaignChecks: async () => [],
        campaignRehearse: async (_c, _camp, i) => {
          runs.push(i);
          return runs.length === 1 ? { ok: false, at: 'now', detail: 'exit 1: constraint violated' } : { ok: true, at: 'now', detail: 'passed on the synthetic seed' };
        },
        now: () => Date.now(),
      },
      join(world.dir, 'tickets'),
    );
    const c = newCampaign(campaign({ id: 'MIG-7', steps: [stepOf()] }));
    approve(c);
    svc.campaigns.save(c);
    await svc.tick();
    let got = svc.campaigns.get('MIG-7')!;
    expect(got.status).toBe('paused');
    expect(got.pausedBecause).toContain('the rehearsal failed: exit 1: constraint violated');
    expect(() => doneByHand(got)).toThrow(/rehearsal/);
    // The owner fixes the rehearsal and resumes: it runs again and now the person is asked with a passing one behind them.
    resume(got);
    svc.campaigns.save(got);
    await svc.tick();
    got = svc.campaigns.get('MIG-7')!;
    expect(runs).toEqual([0, 0]);
    expect(got.pausedBecause).toContain('rehearsed on the synthetic seed: passed');
    expect(doneByHand(got)).toBe(0);
  });
});
