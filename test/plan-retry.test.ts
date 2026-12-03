import { describe, expect, it } from 'vitest';
import { retryNote } from '../src/agents/runner.js';
import { runTicket } from '../src/orchestrator.js';
import { makeWorld } from './helpers.js';

describe('a plan that does not parse gets one more try, told why', () => {
  it('says nothing on the first try and quotes the error on the second', () => {
    expect(retryNote(undefined)).toBe('');
    const note = retryNote('campaign.goal: Required');
    expect(note).toContain('previous plan was rejected');
    expect(note).toContain('campaign.goal: Required');
  });

  it('stops with the schema error after two bad plans, and the second try carries the first error', async () => {
    const world = makeWorld();
    const deps = world.deps({ plan: { ticket: 'BUG-1', kind: 'chore', summary: 'x', campaign: { steps: [] }, targetLevel: 'L0', doneMeans: 'x' } as never });
    const r = await runTicket(deps, 'BUG-1');
    expect(r.outcome).toBe('stopped');
    expect(r.reason).toContain('planner did not produce a valid plan');
    const plans = deps.runner.calls.filter((c) => c.role === 'investigator');
    expect(plans).toHaveLength(2);
    expect(plans[0]!.previousError).toBeUndefined();
    expect(plans[1]!.previousError).toBeTruthy();
  });
});
