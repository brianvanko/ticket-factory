import { describe, expect, it } from 'vitest';
import { PlanSchema } from '../src/plan/schema.js';
import { bumpFromLabels, repoRowProblems, VerifyRequestSchema, verifyInputFrom } from '../src/verify/request.js';
import { makeWorld, PLAN } from './helpers.js';

describe('one verification policy for every entry point', () => {
  const world = makeWorld();
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  const request = (plan: unknown, extra: Record<string, unknown> = {}) =>
    VerifyRequestSchema.parse({ ticket: 'BUG-1', plan, repos: [{ name: 'api', baseSha: A, headSha: B }, { name: 'web', baseSha: A, headSha: B }], ...extra });

  it('keeps the proof the ticket asks for even when the plan asks for less (the CI path)', () => {
    // The plan says chore at L0; the ticket is a bug, so the floor applies exactly as it does in `run`.
    const lowered = { ...PLAN, kind: 'chore', targetLevel: 'L0', repro: undefined };
    const input = verifyInputFrom(world.ctx, request(lowered, { ticketKind: 'bug' }), '/tmp/out', {});
    expect(input.plan.kind).toBe('bug');
    expect(input.plan.targetLevel).not.toBe('L0');
    expect(input.ticketKind).toBe('bug');
  });

  it('gives the same input for the same request however it arrived', () => {
    const plan = PlanSchema.parse(PLAN);
    const viaFile = verifyInputFrom(world.ctx, request(JSON.parse(JSON.stringify(plan)), { ticketKind: 'bug', bump: { advisories: ['GHSA-x'] } }), '/tmp/out', { api: A, web: A });
    const viaLog = verifyInputFrom(world.ctx, request(plan, { ticketKind: 'bug', bump: bumpFromLabels(['security-bump', 'advisory:GHSA-x']) }), '/tmp/out', { api: A, web: A });
    expect(viaLog).toEqual(viaFile);
  });

  it('carries the bump scope, the design mapping and the criteria claims', () => {
    const input = verifyInputFrom(world.ctx, request(PLAN, { design: [{ image: 'a.png', story: 's' }], criteria: { texts: ['one'], claims: [] } }), '/tmp/out', {});
    expect(input.design).toEqual([{ image: 'a.png', story: 's' }]);
    expect(input.criteria).toEqual({ texts: ['one'], claims: [] });
  });

  it('refuses a request that is not valid', () => {
    expect(() => VerifyRequestSchema.parse({ ticket: 'BUG-1', plan: PLAN, repos: [{ name: 'api', baseSha: 'not-a-sha', headSha: B }] })).toThrow();
    expect(() => verifyInputFrom(world.ctx, request({ ...PLAN, repos: [{ name: 'nope', task: 't', criteria: [] }] }), '/tmp/out', {})).toThrow(/not in the service map/);
  });

  it('refuses rows the plane would list without verifying', () => {
    const rows = (r: { name: string; baseSha: string; headSha: string }[]) => VerifyRequestSchema.parse({ ticket: 'BUG-1', plan: PLAN, repos: r });
    const api = { name: 'api', baseSha: A, headSha: B };
    const web = { name: 'web', baseSha: A, headSha: B };
    // a second row for the same repo: the plane would check the first and list both
    expect(() => verifyInputFrom(world.ctx, rows([api, web, { ...api, headSha: 'c'.repeat(40) }]), '/tmp/out', {})).toThrow(/api is listed more than once/);
    // a repo that is not in the service map
    expect(() => verifyInputFrom(world.ctx, rows([api, web, { ...api, name: 'ghost' }]), '/tmp/out', {})).toThrow(/ghost is not a repo of the service map/);
    // a plan repo with no commits
    expect(() => verifyInputFrom(world.ctx, rows([api]), '/tmp/out', {})).toThrow(/plan changes web but the request has no commits/);
    // a base commit that is not the pinned one
    expect(() => verifyInputFrom(world.ctx, rows([api, web]), '/tmp/out', { api: 'd'.repeat(40) })).toThrow(/not the pinned/);
    expect(repoRowProblems(['api', 'web'], ['api', 'web'], [api, web], { api: A })).toEqual([]);
  });
});
