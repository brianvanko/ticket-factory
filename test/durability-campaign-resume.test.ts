import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { approve, newCampaign, resume } from '../src/campaign/engine.js';
import { CampaignSchema } from '../src/campaign/model.js';
import { Service } from '../src/service/service.js';
import { makeWorld } from './helpers.js';

const campaign = CampaignSchema.parse({
  id: 'FAC-48',
  title: 'Move to the new client',
  goal: 'No code calls the old client.',
  repos: ['api'],
  steps: [{ title: 'Add the new client', task: 'Add it.', kind: 'chore' }],
});

interface Issue { key: string; fields: { labels: string[] } }

class FakeJiraApi {
  issues: Issue[] = [];
  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    if (method === 'POST' && path === '/rest/api/3/issue') {
      const fields = (body as { fields: Issue['fields'] }).fields;
      const issue = { key: `FAC-${100 + this.issues.length}`, fields };
      this.issues.push(issue);
      return { key: issue.key } as T;
    }
    if (method === 'GET' && path.startsWith('/rest/api/3/search/jql')) {
      const label = /labels = "([^"]+)"/.exec(decodeURIComponent(path.split('jql=')[1]!.split('&')[0]!))![1]!;
      return { issues: this.issues.filter((i) => i.fields.labels.includes(label)).map((i) => ({ key: i.key })) } as T;
    }
    throw new Error(`unexpected ${method} ${path}`);
  }
}

function setup() {
  const world = makeWorld();
  const api = new FakeJiraApi();
  const svc = new Service(
    world.ctx,
    {
      wire: () => world.deps({}),
      runTicket: async (_d: unknown, id: string) => ({ ticket: id, outcome: 'prs-open', prs: [], rounds: 1 }),
      maintain: async () => {
        throw new Error('unused');
      },
      campaignChecks: async () => [],
      jiraSteps: () => api,
      now: () => Date.now(),
      say: () => undefined,
    } as never,
    join(world.dir, 'tickets'),
  );
  Object.assign(svc, { tracker: { comment: async () => undefined } });
  world.ctx.config.adapters.tracker = 'jira';
  world.ctx.config.adapters.jiraProject = 'FAC';
  const c = newCampaign(campaign);
  approve(c);
  svc.campaigns.save(c);
  return { api, svc };
}

describe('resuming a campaign step whose job was held', () => {
  it('queues a new job for the new attempt, rejects the held one, and makes one issue per attempt', async () => {
    const { api, svc } = setup();
    await svc.tick();
    const first = svc.queue.list().filter((j) => j.kind === 'ticket');
    expect(first).toHaveLength(1);
    svc.queue.set(first[0]!.id, 'held', 'over the daily budget');
    await svc.tick(); // sees the held job, marks the step failed and pauses
    expect(svc.campaigns.get('FAC-48')!.status).toBe('paused');
    expect(api.issues).toHaveLength(1);

    const s = svc.campaigns.get('FAC-48')!;
    resume(s);
    svc.campaigns.save(s);
    await svc.tick();
    const now = svc.campaigns.get('FAC-48')!;
    expect(now.status).toBe('running'); // not paused again by the old held job
    expect(now.steps[0]).toMatchObject({ status: 'running', attempt: 2 });
    expect(now.steps[0]!.jobId).not.toBe(first[0]!.id);
    expect(svc.queue.get(first[0]!.id)!.status).toBe('rejected');
    expect(api.issues).toHaveLength(2); // one per attempt

    await svc.tick(); // nothing new without another resume
    expect(api.issues).toHaveLength(2);
  });

  it('keeps one job and one issue when the same attempt is seen twice (a crash between queueing and saving)', async () => {
    const { api, svc } = setup();
    await svc.tick();
    const before = svc.queue.list().filter((j) => j.kind === 'ticket').length;
    svc.queue.set(svc.queue.list().find((j) => j.kind === 'ticket')!.id, 'held', 'kept active for this test'); // the job is still there
    const s = svc.campaigns.get('FAC-48')!;
    s.steps[0]!.status = 'pending'; // the save after queueing was lost
    s.steps[0]!.jobId = undefined;
    svc.campaigns.save(s);
    await svc.tick();
    expect(svc.queue.list().filter((j) => j.kind === 'ticket')).toHaveLength(before);
    expect(api.issues).toHaveLength(1);
    expect(svc.campaigns.get('FAC-48')!.steps[0]!.jobId).toBe(svc.queue.list().find((j) => j.kind === 'ticket')!.id);
  });
});
