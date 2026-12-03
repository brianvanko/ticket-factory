import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { answersFor, recordAnswer } from '../src/log/revision.js';
import { snapshotDiff } from '../src/intake/pinned.js';
import { Service, type ServiceHooks } from '../src/service/service.js';
import type { Ticket, Tracker, TicketSnapshot, TrackerAnswer } from '../src/intake/tracker.js';
import type { RunResult } from '../src/orchestrator.js';
import { makeWorld } from './helpers.js';

const ok = (ticket: string, over: Partial<RunResult> = {}): RunResult => ({ ticket, outcome: 'prs-open', prs: [], rounds: 1, ...over });

/** A Jira stand-in that counts every call, so a test can see that a self-filed ticket never touched it. */
class FakeJira implements Tracker {
  calls: string[] = [];
  labelled: string[] = [];
  listError: Error | null = null;
  problems: string[] = [];
  ticket: Ticket = { id: 'X-1', title: 'Wrong total', description: 'The total is wrong.', kind: 'bug', labels: ['factory-ready'] };
  snap: TicketSnapshot = { hash: 'h1', attachmentIds: ['9'], approvedAt: '2030-01-02T00:00:00.000Z' };
  replies: TrackerAnswer[] = [];
  comments: string[] = [];

  async get(id: string): Promise<Ticket> {
    this.calls.push(`get ${id}`);
    return { ...this.ticket, id };
  }
  async readPinned(id: string): Promise<{ ticket: Ticket; snapshot: TicketSnapshot }> {
    this.calls.push(`readPinned ${id}`);
    return { ticket: { ...this.ticket, id }, snapshot: { hash: this.snap.hash, attachmentIds: this.snap.attachmentIds } };
  }
  async snapshot(id: string): Promise<TicketSnapshot> {
    this.calls.push(`snapshot ${id}`);
    return this.snap;
  }
  async comment(id: string, marker: string): Promise<void> {
    this.calls.push(`comment ${id}`);
    this.comments.push(marker);
  }
  async listByLabel(): Promise<string[]> {
    if (this.listError) throw this.listError;
    return this.labelled;
  }
  async answers(): Promise<string[]> {
    return this.replies.map((r) => r.text);
  }
  async answersWithIds(): Promise<TrackerAnswer[]> {
    return this.replies;
  }
}

function setup(jira: FakeJira, hooks: Partial<ServiceHooks> = {}, config: Record<string, unknown> = {}) {
  const world = makeWorld();
  world.ctx.paths = { ...world.ctx.paths, workspace: join(world.dir, 'workspace') };
  Object.assign(world.ctx.config.service, config);
  world.ctx.config.service.alerts = { channels: [{ type: 'command', command: 'notify', args: [] }], repeatHours: 6, budgetWarnAt: 0.8, stallSeconds: 300 } as never;
  let t = Date.parse('2026-01-01T00:00:00Z');
  const sent: string[] = [];
  const svc = new Service(
    world.ctx,
    {
      wire: () => ({ ...world.deps({}), tracker: jira }),
      runTicket: async (d: { tracker: Tracker }, id: string) => {
        await d.tracker.get(id);
        return ok(id);
      },
      maintain: async () => {
        throw new Error('no maintain here');
      },
      alertDeps: { run: async (_c: string, _a: string[], env: Record<string, string>) => void sent.push(`${env.FACTORY_ALERT_TITLE}: ${env.FACTORY_ALERT_BODY}`) },
      now: () => t,
      say: () => undefined,
      ...hooks,
    } as never,
    join(world.dir, 'tickets'),
  );
  // The service was built on the file tracker; from here on the workspace uses Jira.
  Object.assign(svc, { tracker: jira });
  world.ctx.config.adapters.tracker = 'jira';
  return { world, svc, sent, advance: (ms: number) => (t += ms) };
}
const trigger = { triggers: [{ type: 'backlog', label: 'factory-ready', everyMinutes: 1 }] };

describe('a ticket an owner approved by label is pinned', () => {
  it('queues the ticket with the snapshot of what the owner approved', async () => {
    const jira = new FakeJira();
    jira.labelled = ['X-1'];
    const { svc } = setup(jira, {}, trigger);
    await svc.tick();
    const job = svc.queue.list().find((j) => j.target === 'X-1')!;
    expect(job.data.snapshot).toMatchObject({ hash: 'h1', attachmentIds: ['9'], approvedAt: '2030-01-02T00:00:00.000Z' });
  });

  it('runs it while it matches, and holds it, comments and alerts once the text, the attachments or the labels changed', async () => {
    const jira = new FakeJira();
    jira.labelled = ['X-1'];
    const { svc, sent } = setup(jira, {}, trigger);
    await svc.tick(); // queued with the snapshot and run: still as approved
    expect(svc.queue.list().find((j) => j.target === 'X-1')).toMatchObject({ status: 'done' });

    const late = new FakeJira();
    const third = setup(late, {}, trigger);
    const id = third.svc.queue.enqueue({ kind: 'ticket', target: 'X-3', source: 'human', data: { snapshot: late.snap } }).id;
    late.snap = { hash: 'h2', attachmentIds: ['9', '10'] }; // the issue was edited after it was approved
    await third.svc.tick();
    expect(third.svc.queue.get(id)).toMatchObject({ status: 'held', attempts: 1 });
    expect(third.svc.queue.get(id)!.note).toMatch(/changed after it was approved: title, description, type or control labels, attachments/);
    expect(late.comments).toEqual(['snapshot-changed:X-3:h1']);
    await new Promise((r) => setTimeout(r, 20));
    expect(third.sent.join()).toMatch(/X-3 changed after approval/);
    expect(sent).toEqual([]);
  });

  it('starts a held ticket again only when an owner added the label again after the change', async () => {
    const jira = new FakeJira();
    const { svc, advance } = setup(jira, {}, trigger);
    const id = svc.queue.enqueue({ kind: 'ticket', target: 'X-4', source: 'human', data: { snapshot: { hash: 'old', attachmentIds: [], approvedAt: '2030-01-02T00:00:00.000Z' } } }).id;
    await svc.tick(); // the hash differs from `old`: held
    expect(svc.queue.get(id)!.status).toBe('held');
    jira.labelled = ['X-4'];
    advance(120_000);
    jira.snap = { hash: 'h1', attachmentIds: ['9'], approvedAt: '2030-01-02T00:00:00.000Z' }; // same approval as before: not re-approved
    await svc.tick();
    expect(svc.queue.get(id)!.status).toBe('held');
    jira.snap = { hash: 'h1', attachmentIds: ['9'], approvedAt: '2030-01-09T00:00:00.000Z' }; // the owner labelled it again
    advance(120_000);
    await svc.tick();
    expect(svc.queue.get(id)).toMatchObject({ status: 'done' });
  });

  it('compares title, text, attachments and control labels, and ignores the order of attachments', () => {
    expect(snapshotDiff({ hash: 'a', attachmentIds: ['1', '2'] }, { hash: 'a', attachmentIds: ['2', '1'] })).toEqual([]);
    expect(snapshotDiff({ hash: 'a', attachmentIds: [] }, { hash: 'b', attachmentIds: [] })).toHaveLength(1);
    expect(snapshotDiff({ hash: 'a', attachmentIds: [] }, { hash: 'a', attachmentIds: ['1'] })).toEqual(['attachments']);
  });
});

describe('a backlog that cannot be read in full starts nothing', () => {
  it('says so, and queues nothing from a failed or cut-off search', async () => {
    const jira = new FakeJira();
    jira.listError = new Error('Jira search for label "factory-ready" has more than 1000 issues; refusing to work from a partial list');
    const { svc, sent } = setup(jira, {}, trigger);
    await svc.tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(svc.queue.list()).toHaveLength(0);
    expect(sent.join()).toMatch(/could not read the "factory-ready" backlog.*partial list/);
  });

  it('reports issues whose history could not be judged', async () => {
    const jira = new FakeJira();
    jira.problems = ['A-6: the label history does not add up, so it was not started'];
    const { svc, sent } = setup(jira, {}, trigger);
    await svc.tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(sent.join()).toMatch(/could not be judged.*A-6/);
  });
});

describe('a ticket the factory filed for itself under Jira', () => {
  const draft = (id: string) => ({ id, title: 'Alert: disk full', description: 'The disk is full.', kind: 'chore', labels: ['factory'] });

  it('runs from its stored draft, never looking the key up in Jira', async () => {
    const jira = new FakeJira();
    let seen: Ticket | undefined;
    const { svc } = setup(jira, {
      runTicket: async (d: { tracker: Tracker }, id: string) => {
        seen = await d.tracker.get(id);
        await d.tracker.comment(id, `prset:${id}`, 'PRs are open.');
        return ok(id);
      },
    } as never);
    const id = svc.queue.enqueue({ kind: 'ticket', target: 'FACTORYALERT-1', source: 'self', needsApproval: false, data: { ticket: draft('FACTORYALERT-1') } }).id;
    await svc.tick();
    expect(svc.queue.get(id)).toMatchObject({ status: 'done' });
    expect(seen).toMatchObject({ id: 'FACTORYALERT-1', title: 'Alert: disk full' });
    expect(jira.calls).toEqual([]); // not one call to Jira, not even the comment
  });

  it('refuses a self-filed id that could be a Jira key, and does not touch the issue that has it', async () => {
    const jira = new FakeJira();
    let ran = false;
    const { svc } = setup(jira, { runTicket: async (_d: unknown, id: string) => ((ran = true), ok(id)) } as never);
    const id = svc.queue.enqueue({ kind: 'ticket', target: 'ALERT-1', source: 'self', needsApproval: false, data: { ticket: draft('ALERT-1') } }).id;
    await svc.tick();
    expect(ran).toBe(false);
    expect(svc.queue.get(id)).toMatchObject({ status: 'failed' });
    expect(svc.queue.get(id)!.note).toMatch(/not in the factory's own ticket namespace/);
    expect(jira.calls).toEqual([]);
  });

  it('gives alert tickets ids a Jira project cannot have, and keeps the plain ids under the file tracker', async () => {
    const jira = new FakeJira();
    const { world, svc } = setup(jira, {}, { triggers: [{ type: 'inbox' }] });
    mkdirSync(join(world.ctx.paths.workspace, 'inbox'), { recursive: true });
    writeFileSync(join(world.ctx.paths.workspace, 'inbox', 'a.json'), JSON.stringify({ source: 'monitor', title: 'Disk full', body: 'the disk is full' }));
    await svc.tick();
    expect(svc.queue.list().map((j) => j.target)).toEqual(['FACTORYALERT-1']);
    expect('FACTORYALERT'.length).toBeGreaterThan(10); // longer than Jira's default project-key limit
  });
});

describe('an answer is recorded once, even across a crash', () => {
  it('records each comment by its id and repeats only the requeue if the service stopped between the two', async () => {
    const jira = new FakeJira();
    let asked = false;
    const { world, svc, advance } = setup(jira, { runTicket: async (_d: unknown, id: string) => (asked ? ok(id) : ((asked = true), ok(id, { outcome: 'needs-info', reason: 'Which currency?' }))) } as never);
    const id = svc.queue.enqueue({ kind: 'ticket', target: 'X-5', source: 'human' }).id;
    await svc.tick();
    expect(svc.queue.get(id)!.status).toBe('waiting');
    advance(1000);
    jira.replies = [{ id: 'c-77', text: 'US dollars.' }];
    // The service recorded the answer and stopped before it queued the job again.
    recordAnswer(world.open().log, 'X-5', 'US dollars.', ['c-77']);
    expect(svc.queue.get(id)!.status).toBe('waiting');
    const r = await svc.tick();
    expect(r.requeued).toBe(1);
    expect(svc.queue.get(id)!.status).toBe('done'); // requeued and run
    expect(answersFor(world.open().log, 'X-5')).toHaveLength(1); // not recorded a second time
  });

  it('records a new comment once and a repeated read of it not at all', async () => {
    const jira = new FakeJira();
    const { world, svc, advance } = setup(jira, { runTicket: async (_d: unknown, id: string) => ok(id, { outcome: 'needs-info', reason: 'Which currency?' }) } as never);
    svc.queue.enqueue({ kind: 'ticket', target: 'X-6', source: 'human' });
    await svc.tick();
    advance(1000);
    jira.replies = [{ id: 'c-1', text: 'US dollars.' }];
    await svc.tick();
    expect(answersFor(world.open().log, 'X-6').map((a) => [a.text, a.ids])).toEqual([['US dollars.', ['c-1']]]);
  });
});
