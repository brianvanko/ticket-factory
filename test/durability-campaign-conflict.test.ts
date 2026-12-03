import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { abort, approve, newCampaign } from '../src/campaign/engine.js';
import { CampaignSchema } from '../src/campaign/model.js';
import { CampaignConflictError, CampaignStore } from '../src/campaign/store.js';
import { Service } from '../src/service/service.js';
import { makeWorld } from './helpers.js';

const make = (id = 'MIG-1') =>
  CampaignSchema.parse({ id, title: 'Move', goal: 'Done.', repos: ['api'], steps: [{ title: 'One', task: 'Do it.', kind: 'chore' }] });

describe('two writers of one campaign file', () => {
  it('refuses a save that was based on an older copy, and tells the caller to load again', () => {
    const store = new CampaignStore(mkdtempSync(join(tmpdir(), 'camp-rev-')));
    store.save(newCampaign(make()));
    const a = store.get('MIG-1')!;
    const b = store.get('MIG-1')!;
    a.history.push({ at: 'x', event: 'a changed it' });
    store.save(a);
    b.history.push({ at: 'y', event: 'b changed it' });
    expect(() => store.save(b)).toThrow(CampaignConflictError);
    expect(store.get('MIG-1')!.history.map((h) => h.event)).toContain('a changed it');
    expect(store.get('MIG-1')!.history.map((h) => h.event)).not.toContain('b changed it');
    // after loading again, a save goes through
    const c = store.get('MIG-1')!;
    c.history.push({ at: 'z', event: 'c changed it' });
    store.save(c);
    expect(store.get('MIG-1')!.history.map((h) => h.event)).toContain('c changed it');
  });

  it('lets one in-memory state be saved again and again', () => {
    const store = new CampaignStore(mkdtempSync(join(tmpdir(), 'camp-rev-')));
    const s = newCampaign(make());
    store.save(s);
    store.save(s);
    s.history.push({ at: 'x', event: 'again' });
    store.save(s);
    expect(store.get('MIG-1')!.history.map((h) => h.event)).toContain('again');
  });

  it('leaves no temporary file behind, and two saves never share one name', () => {
    const dir = mkdtempSync(join(tmpdir(), 'camp-tmp-'));
    const store = new CampaignStore(dir);
    const s = newCampaign(make());
    store.save(s);
    store.save(s);
    expect(readdirSync(dir).filter((f) => f.includes('.tmp'))).toEqual([]);
    expect(existsSync(join(dir, 'MIG-1.json'))).toBe(true);
  });

  it('keeps an owner abort made while the service was busy with the same campaign', async () => {
    const world = makeWorld();
    const ticketsDir = join(world.dir, 'tickets');
    const svc = new Service(
      world.ctx,
      {
        wire: () => world.deps({}),
        runTicket: async (_d: unknown, id: string) => ({ ticket: id, outcome: 'prs-open', prs: [], rounds: 1 }),
        maintain: async () => {
          throw new Error('unused');
        },
        // While the service runs the done checks, the owner aborts from another process.
        campaignChecks: async () => {
          const other = new CampaignStore(join(world.ctx.paths.state, 'campaigns'));
          const fresh = other.get('MIG-1')!;
          abort(fresh, 'owner stopped it');
          other.save(fresh);
          return [];
        },
        now: () => Date.now(),
        say: () => undefined,
      } as never,
      ticketsDir,
    );
    const c = newCampaign(make());
    approve(c);
    c.steps[0]!.status = 'accepted';
    svc.campaigns.save(c);
    await svc.tick();
    expect(svc.campaigns.get('MIG-1')!.status).toBe('aborted');
  });
});
