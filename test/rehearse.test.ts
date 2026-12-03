import { describe, expect, it } from 'vitest';
import { rehearseStep } from '../src/campaign/rehearse.js';
import { CampaignSchema } from '../src/campaign/model.js';
import { makeWorld } from './helpers.js';

const campaign = (steps: object[], repos = ['api']) => CampaignSchema.parse({ id: 'MIG-1', title: 't', goal: 'g', repos, steps });

describe('rehearsal runner, before any container starts', () => {
  const step = { title: 'Backfill', task: 'A person runs it and checks.', irreversible: true, rehearse: true };

  it('says so when the repo gives no rehearsal command, and never runs anything', async () => {
    const { ctx } = makeWorld();
    const r = await rehearseStep(ctx, campaign([step]), 0);
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('api has no commands.rehearse');
  });

  it('says so when the step names no repo in a campaign with several', async () => {
    const { ctx } = makeWorld();
    const r = await rehearseStep(ctx, campaign([step], ['api', 'web']), 0);
    expect(r).toMatchObject({ ok: false, detail: 'the step names no repo' });
  });

  it('says so for a repo that is not in the service map, and for a step that does not exist', async () => {
    const { ctx } = makeWorld();
    expect((await rehearseStep(ctx, campaign([{ ...step, repo: 'nope' }]), 0)).detail).toContain('nope is not in the service map');
    expect((await rehearseStep(ctx, campaign([step]), 3)).detail).toContain('step 4 does not exist');
  });
});
