import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { newCampaign, stepTicketId } from '../src/campaign/engine.js';
import { CampaignSchema } from '../src/campaign/model.js';
import { CampaignStore } from '../src/campaign/store.js';

const make = (id: string) => CampaignSchema.parse({ id, title: 'Move', goal: 'Done.', repos: ['api'], steps: [{ title: 'One', task: 'Do it.', kind: 'chore' }] });

describe('step ticket ids', () => {
  it('keep the exact values they have today for ordinary campaign ids', () => {
    expect(stepTicketId('MIG-1', 0)).toBe('MIG1S1-1');
    expect(stepTicketId('MIG-1', 1)).toBe('MIG1S2-1');
    expect(stepTicketId('FAC-48', 0)).toBe('FAC48S1-1');
    expect(stepTicketId('FAC-48', 0, 4)).toBe('FAC48S1-4');
    expect(stepTicketId('PLAT-203', 2, 2)).toBe('PLAT203S3-2');
  });

  it('collide for MIG-11 and MIG1-1, which is why a second such campaign is refused', () => {
    expect(stepTicketId('MIG-11', 0)).toBe(stepTicketId('MIG1-1', 0));
  });

  it('are refused when a new campaign would share step ticket ids with an existing one', () => {
    const store = new CampaignStore(mkdtempSync(join(tmpdir(), 'camp-ids-')));
    store.save(newCampaign(make('MIG-11')));
    expect(() => store.save(newCampaign(make('MIG1-1')))).toThrow(/share step ticket ids with MIG-11/);
    expect(store.get('MIG1-1')).toBeUndefined();
  });

  it('allow saving an existing campaign again and unrelated campaigns side by side', () => {
    const store = new CampaignStore(mkdtempSync(join(tmpdir(), 'camp-ids-')));
    const a = newCampaign(make('MIG-11'));
    store.save(a);
    store.save(a);
    store.save(newCampaign(make('MIG-12')));
    store.save(newCampaign(make('FAC-48')));
    expect(store.list().map((s) => s.campaign.id).sort()).toEqual(['FAC-48', 'MIG-11', 'MIG-12']);
  });
});
