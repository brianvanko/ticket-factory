import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { approve, newCampaign, redo } from '../src/campaign/engine.js';
import { stepMarker } from '../src/campaign/jira-steps.js';
import { CampaignSchema, type Campaign } from '../src/campaign/model.js';
import { Service } from '../src/service/service.js';
import { makeWorld } from './helpers.js';

const campaign = (id = 'FAC-48'): Campaign =>
  CampaignSchema.parse({
    id,
    title: 'Move to the new client',
    goal: 'No code calls the old client.',
    repos: ['api'],
    steps: [
      { title: 'Add the new client', task: 'Add it.', kind: 'chore' },
      { title: 'Switch the callers', task: 'Switch them.', kind: 'feature' },
    ],
  });

interface Issue { key: string; fields: { summary: string; labels: string[]; issuetype: { name: string }; project: { key: string } } }

/** A Jira stand-in: it makes issues, finds them by label, and records every call. No network. */
class FakeJiraApi {
  issues: Issue[] = [];
  calls: string[] = [];
  failCreate: string | null = null;
  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    this.calls.push(`${method} ${path.split('?')[0]}`);
    if (method === 'POST' && path === '/rest/api/3/issue') {
      if (this.failCreate) throw new Error(this.failCreate);
      const fields = (body as { fields: Issue['fields'] }).fields;
      const issue = { key: `FAC-${100 + this.issues.length}`, fields };
      this.issues.push(issue);
      return { key: issue.key } as T;
    }
    if (method === 'GET' && path.startsWith('/rest/api/3/search/jql')) {
      const jql = decodeURIComponent(path.split('jql=')[1]!.split('&')[0]!);
      const label = /labels = "([^"]+)"/.exec(jql)![1]!;
      return { issues: this.issues.filter((i) => i.fields.labels.includes(label)).map((i) => ({ key: i.key })) } as T;
    }
    throw new Error(`unexpected ${method} ${path}`);
  }
}

function setup(over: { project?: string | null; stepLabels?: string[] } = {}) {
  const world = makeWorld();
  const api = new FakeJiraApi();
  const comments: { on: string; marker: string; body: string }[] = [];
  const ticketsDir = join(world.dir, 'tickets');
  const svc = new Service(
    world.ctx,
    {
      wire: () => world.deps({}),
      runTicket: async (_d: unknown, id: string) => ({ ticket: id, outcome: 'prs-open', prs: [], rounds: 1 }),
      maintain: async () => { throw new Error('unused'); },
      campaignChecks: async () => [],
      jiraSteps: () => api,
      now: () => Date.now(),
      say: () => undefined,
    } as never,
    ticketsDir,
  );
  // The service was built on the file tracker; from here on the workspace uses Jira.
  Object.assign(svc, { tracker: { comment: async (on: string, marker: string, body: string) => void comments.push({ on, marker, body }) } });
  world.ctx.config.adapters.tracker = 'jira';
  if (over.project !== null) world.ctx.config.adapters.jiraProject = over.project ?? 'FAC';
  if (over.stepLabels) world.ctx.config.campaign.stepLabels = over.stepLabels;
  const c = newCampaign(campaign());
  approve(c);
  svc.campaigns.save(c);
  return { world, api, svc, comments, ticketsDir };
}

describe('a campaign on the Jira tracker', () => {
  it('creates exactly one issue for the step, records its key, queues that key, and writes no ticket file', async () => {
    const { api, svc, ticketsDir } = setup();
    await svc.tick();
    expect(api.issues).toHaveLength(1);
    const issue = api.issues[0]!;
    expect(issue.fields.project.key).toBe('FAC');
    expect(issue.fields.summary).toContain('Step 1 of 2');
    expect(issue.fields.issuetype.name).toBe('Task');
    const s = svc.campaigns.get('FAC-48')!;
    expect(s.steps[0]).toMatchObject({ status: 'running', ticketKey: issue.key, ticket: issue.key });
    expect(svc.queue.list().find((j) => j.kind === 'ticket')!.target).toBe(issue.key);
    expect(existsSync(join(ticketsDir, 'FAC48S1-1.json'))).toBe(false);
    // a later tick does not make another
    await svc.tick();
    expect(api.issues).toHaveLength(1);
  });

  it('never adds the factory label by default, and adds it only when the workspace lists it', async () => {
    const plain = setup();
    await plain.svc.tick();
    expect(plain.api.issues[0]!.fields.labels).toEqual(['campaign:FAC-48', stepMarker('FAC-48', 1, 1)]);
    expect(plain.api.issues[0]!.fields.labels).not.toContain('factory');
    const listed = setup({ stepLabels: ['factory'] });
    await listed.svc.tick();
    expect(listed.api.issues[0]!.fields.labels).toContain('factory');
  });

  it('maps a feature step to a Story, so its kind survives the round trip', async () => {
    const { api, svc } = setup();
    const s = svc.campaigns.get('FAC-48')!;
    s.steps[0]!.status = 'accepted';
    svc.campaigns.save(s);
    await svc.tick();
    expect(api.issues[0]!.fields.issuetype.name).toBe('Story');
  });

  it('finds the issue again after a crash between creating it and saving its key, and makes no second one', async () => {
    const { api, svc } = setup();
    const realSave = svc.campaigns.save.bind(svc.campaigns);
    let crashed = false;
    svc.campaigns.save = (s) => {
      if (!crashed && s.steps[0]!.ticketKey) {
        crashed = true;
        throw new Error('simulated crash: the key was never written');
      }
      realSave(s);
    };
    await expect(svc.tick()).rejects.toThrow(/simulated crash/);
    expect(api.issues).toHaveLength(1);
    expect(svc.campaigns.get('FAC-48')!.steps[0]!.ticketKey).toBeUndefined();
    await svc.tick(); // the restart: the marker label finds the issue
    expect(api.issues).toHaveLength(1);
    expect(svc.campaigns.get('FAC-48')!.steps[0]).toMatchObject({ status: 'running', ticketKey: api.issues[0]!.key });
  });

  it('reuses a key that was saved before the step was queued, without calling Jira at all', async () => {
    const { api, svc } = setup();
    const s = svc.campaigns.get('FAC-48')!;
    s.steps[0]!.ticketKey = 'FAC-77';
    svc.campaigns.save(s);
    await svc.tick();
    expect(api.calls).toEqual([]);
    expect(svc.queue.list().find((j) => j.kind === 'ticket')!.target).toBe('FAC-77');
  });

  it('gives a redone step a new issue and says which issue it replaces', async () => {
    const { api, svc, comments } = setup();
    await svc.tick();
    const first = api.issues[0]!.key;
    const s = svc.campaigns.get('FAC-48')!;
    s.steps[0]!.status = 'in-review';
    redo(s);
    svc.campaigns.save(s);
    await svc.tick();
    expect(api.issues).toHaveLength(2);
    expect(api.issues[1]!.fields.labels).toContain(stepMarker('FAC-48', 1, 2));
    const second = api.issues[1]!.key;
    expect(comments.find((c) => c.on === second)!.body).toContain(first);
    // the campaign's own ticket hears about each step once
    expect(comments.filter((c) => c.on === 'FAC-48').map((c) => c.marker)).toEqual(['campaign-step:FAC-48:1:1', 'campaign-step:FAC-48:1:2']);
  });

  it('pauses the campaign, creating nothing, when no Jira project is configured or Jira refuses', async () => {
    const none = setup({ project: null });
    await none.svc.tick();
    expect(none.svc.campaigns.get('FAC-48')).toMatchObject({ status: 'paused', pausedBecause: expect.stringContaining('adapters.jiraProject') });
    expect(none.api.issues).toHaveLength(0);

    const refused = setup();
    refused.api.failCreate = 'issue type Story is not valid';
    await refused.svc.tick();
    expect(refused.svc.campaigns.get('FAC-48')).toMatchObject({ status: 'paused', pausedBecause: expect.stringContaining('could not create the Jira issue for step 1') });
    expect(refused.svc.queue.list().filter((j) => j.kind === 'ticket')).toHaveLength(0);
  });

  it('leaves the file tracker as it was: a ticket file, a derived id, no Jira call', async () => {
    const world = makeWorld();
    const api = new FakeJiraApi();
    const svc = new Service(
      world.ctx,
      { wire: () => world.deps({}), runTicket: async (_d: unknown, id: string) => ({ ticket: id, outcome: 'prs-open', prs: [], rounds: 1 }), maintain: async () => { throw new Error('unused'); }, campaignChecks: async () => [], jiraSteps: () => api, now: () => Date.now() } as never,
      join(world.dir, 'tickets'),
    );
    const c = newCampaign(campaign('MIG-1'));
    approve(c);
    svc.campaigns.save(c);
    await svc.tick();
    expect(existsSync(join(world.dir, 'tickets', 'MIG1S1-1.json'))).toBe(true);
    expect(api.calls).toEqual([]);
    expect(svc.campaigns.get('MIG-1')!.steps[0]!.ticketKey).toBeUndefined();
  });
});
