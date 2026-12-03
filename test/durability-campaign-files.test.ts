import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { approve, newCampaign } from '../src/campaign/engine.js';
import { CampaignSchema } from '../src/campaign/model.js';
import { CampaignStore } from '../src/campaign/store.js';
import { Service } from '../src/service/service.js';
import { makeWorld } from './helpers.js';

const make = (id: string) =>
  CampaignSchema.parse({ id, title: 'Move', goal: 'Done.', repos: ['api'], steps: [{ title: 'One', task: 'Do it.', kind: 'chore' }] });

describe('one unreadable campaign file', () => {
  it('is reported by the store and does not hide the readable campaigns', () => {
    const dir = mkdtempSync(join(tmpdir(), 'camp-store-'));
    const store = new CampaignStore(dir);
    const good = newCampaign(make('MIG-1'));
    store.save(good);
    writeFileSync(join(dir, 'MIG-2.json'), '{"campaign": {"id": "MIG-2"'); // truncated
    writeFileSync(join(dir, 'MIG-3.json'), JSON.stringify({ campaign: { id: 'MIG-3' }, status: 'running', steps: [], history: [] })); // fails the schema
    expect(store.list().map((s) => s.campaign.id)).toEqual(['MIG-1']);
    const problems = store.problems();
    expect(problems.map((p) => p.file).sort()).toEqual(['MIG-2.json', 'MIG-3.json']);
    for (const p of problems) {
      expect(p.reason.length).toBeGreaterThan(0);
      expect(p.reason).not.toContain('\n');
    }
  });

  it('does not stop the service: the other campaign moves and one alert names the file', async () => {
    const world = makeWorld();
    const sent: string[] = [];
    world.ctx.config.service.alerts.channels = [{ type: 'command', command: 'notify', args: [] }];
    const ticketsDir = join(world.dir, 'tickets');
    const svc = new Service(
      world.ctx,
      {
        wire: () => world.deps({}),
        runTicket: async (_d: unknown, id: string) => ({ ticket: id, outcome: 'prs-open', prs: [], rounds: 1 }),
        maintain: async () => {
          throw new Error('unused');
        },
        campaignChecks: async () => [],
        now: () => Date.now(),
        say: () => undefined,
        alertDeps: { run: async (_c: string, _a: string[], env: Record<string, string>) => void sent.push(`${env.FACTORY_ALERT_TITLE} | ${env.FACTORY_ALERT_BODY}`) },
      } as never,
      ticketsDir,
    );
    const good = newCampaign(make('MIG-1'));
    approve(good);
    svc.campaigns.save(good);
    writeFileSync(join(world.ctx.paths.state, 'campaigns', 'MIG-9.json'), '{"campaign"');
    await expect(svc.tick()).resolves.toBeDefined();
    expect(svc.campaigns.get('MIG-1')!.steps[0]!.status).toBe('running');
    await svc.tick();
    const about = sent.filter((m) => m.includes('MIG-9.json'));
    expect(about).toHaveLength(1);
    expect(about[0]).toMatch(/unreadable/);
    expect(about[0]).toMatch(/other work continues/);
  });
});
